// static/js/ws.js

import { state, API_URL, WS_URL } from './state.js';
import {
    signDataJS,
    decryptMessageJS,
    verifySignatureJS,
    decryptSymmetricJS,
    makeAuthHeadersJS,
    directMessageSigData,
    uidSigData,
    changeSigData,
    groupKeySigData,
    fileSigData,
    signDataJS as signJS,
    encryptMessageJS
} from './crypto.js';
import {
    dbSet,
    dbGet,
    dbDel,
    persistChats,
    syncUserGroups,
    getContactPubKey,
    fetchGroupName,
    saveChatToLocalStorage,
    contactSignsMessages,
    markContactSignsMessages
} from './db.js';
import {
    handleIncomingCallOffer,
    handleCallAnswer,
    handleCallRejected,
    handleCallEnded,
    handleIceCandidate
} from './voip.js';
import { playNotification } from './prefs.js';
import { receiveAvatar } from './avatar.js';
import { isVoiceFile, receiveVoice } from './voice.js';
import { verifiedPreview } from './linkpreview.js';

// Yeni mesaj sesi (görüşme sırasında çalmaz; tercih kapalıysa prefs.js susturur)
function notifyIncoming() {
    if (!state.voip.callId) playNotification();
}

// "yazıyor…" sinyali: yalnızca canlı WebSocket üzerinden, kalıcı değildir
// (çevrimdışı kuyruğa ya da REST fallback'e düşmez — gecikmiş bir "yazıyor" anlamsız).
export function sendTyping(recipient, isTyping) {
    if (!recipient || state.isGroup || !state.ws || state.ws.readyState !== WebSocket.OPEN) return;
    state.ws.send(JSON.stringify({ type: "typing", recipient, is_typing: !!isTyping }));
}

// Send read receipt
export async function sendReadReceipt(recipient, timestamp) {
    if (!recipient || !timestamp) return;
    const payload = {
        type: "read_receipt",
        recipient: recipient,
        timestamp: timestamp
    };
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify(payload));
    } else {
        // REST fallback
        const path = "/api/send_ws_fallback";
        const bodyText = JSON.stringify({ payload: JSON.stringify(payload) });
        try {
            const headers = await makeAuthHeadersJS(state.username, state.privateKeyPem, "POST", path, bodyText);
            headers["Content-Type"] = "application/json";
            await fetch(`${API_URL}${path}`, {
                method: "POST",
                headers: headers,
                body: bodyText
            });
        } catch (err) {
            console.error("Failed to send read receipt fallback:", err);
        }
    }
}

// Query user presence
export async function queryUserPresence(partner) {
    try {
        const path = `/api/status/${partner}`;
        const headers = await makeAuthHeadersJS(state.username, state.privateKeyPem, "GET", path);
        const res = await fetch(`${API_URL}${path}`, { headers });
        if (res.status === 200) {
            const data = await res.json();
            window.dispatchEvent(new CustomEvent('presence-updated', { detail: { partner, online: data.online } }));
        }
    } catch (err) {
        console.error("Durum sorgulanamadı:", err);
    }
}

// Gelen birebir mesajın imzasını doğrular (masaüstüyle aynı kurallar):
//   • İmza varsa doğrulanır; geçersizse reddedilir (taklit girişimi).
//   • İlk geçerli imzada kişi "imzalıyor" olarak işaretlenir.
//   • İmza yoksa: kişi daha önce imzalamışsa reddedilir (downgrade saldırısı),
//     hiç imzalamamışsa kabul edilir (eski istemci).
export async function verifyDirectMessage(sender, encryptedPayload, signatureB64) {
    if (signatureB64) {
        const pub = await getContactPubKey(sender);
        if (!pub) {
            console.error(`[Signature] '${sender}' public key'i alınamadı, imza doğrulanamadı.`);
            return false;
        }
        try {
            const ok = await verifySignatureJS(pub, signatureB64,
                directMessageSigData(sender, state.username, encryptedPayload));
            if (ok) {
                if (!(await contactSignsMessages(sender))) await markContactSignsMessages(sender);
                return true;
            }
            console.error(`[Signature] '${sender}' imzası GEÇERSİZ — mesaj reddedildi.`);
        } catch (err) {
            console.error(`[Signature] '${sender}' imza doğrulama hatası:`, err);
        }
        return false;
    }
    if (await contactSignsMessages(sender)) {
        console.error(`[Signature] '${sender}' normalde imzalıyor ama bu mesaj İMZASIZ — reddedildi.`);
        return false;
    }
    return true;
}

export async function verifyFrom(sender, dataBytes, signatureB64) {
    if (!signatureB64) return false;
    const pub = await getContactPubKey(sender);
    if (!pub) return false;
    try {
        return await verifySignatureJS(pub, signatureB64, dataBytes);
    } catch {
        return false;
    }
}

export async function verifyFileMessage(sender, fileUuid, originalName, fileType, viewOnce, signatureB64) {
    if (signatureB64) {
        const ok = await verifyFrom(sender,
            fileSigData(sender, state.username, fileUuid, originalName, fileType, viewOnce),
            signatureB64);
        if (ok) {
            if (!(await contactSignsMessages(sender))) await markContactSignsMessages(sender);
            return true;
        }
        console.error(`[Signature] '${sender}' file_message signature INVALID — rejected.`);
        return false;
    }
    if (await contactSignsMessages(sender)) {
        console.error(`[Signature] '${sender}' sent unsigned file_message — rejected.`);
        return false;
    }
    return true;
}

// Gelen mesajın msg_uid'sini yalnızca gönderenin imzasıyla bağlıysa kabul eder.
// Geçersizse null: mesaj yine gösterilir ama düzenlenemez/silinemez.
export async function verifiedMsgUid(sender, encryptedPayload, msgUid, uidSig) {
    if (!msgUid) return null;
    if (await verifyFrom(sender, uidSigData(sender, state.username, msgUid, encryptedPayload), uidSig)) {
        return msgUid;
    }
    console.warn(`[Edit] '${sender}' mesajının msg_uid imzası geçersiz — kimlik yok sayıldı.`);
    return null;
}

// Sunucunun ret durumları (delivery_ack / WS error / REST kodu) → kullanıcıya metin.
// Masaüstü karşılığı: desktop/ws_client.py::DELIVERY_PROBLEMS
export function deliveryProblemText(status, recipient) {
    switch (status) {
        case "rejected_unknown_recipient":
            return `⚠️ '${recipient}' is not registered on the server; the message was not sent.`;
        case "rejected_queue_full":
            return `⚠️ Too many messages are waiting for '${recipient}'; the message was not sent. Try again after they come online.`;
        case "rate_limited":
            return "⚠️ You are sending too fast; the last message was rejected by the server. Try again in a few seconds.";
        case "payload_too_large":
            return "⚠️ The message was too large and was not sent.";
        default:
            return null;
    }
}

function showDeliveryProblem(status, recipient) {
    const text = deliveryProblemText(status, recipient || "");
    const partner = recipient || state.recipient;
    if (!text || !partner) return;
    window.dispatchEvent(new CustomEvent('system-message', { detail: { partner, text } }));
}

// Canlı WS varsa oradan, yoksa REST fallback ile gönderir.
export async function sendFrameWithFallback(frame) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify(frame));
        return;
    }
    const path = "/api/send_ws_fallback";
    const bodyText = JSON.stringify({ payload: JSON.stringify(frame) });
    const headers = await makeAuthHeadersJS(state.username, state.privateKeyPem, "POST", path, bodyText);
    headers["Content-Type"] = "application/json";
    const res = await fetch(`${API_URL}${path}`, { method: "POST", headers, body: bodyText });
    const status = { 404: "rejected_unknown_recipient", 413: "payload_too_large",
                     422: "payload_too_large", 429: "rejected_queue_full" }[res.status];
    if (status && (frame.type === "message" || frame.type === "file_message")) {
        showDeliveryProblem(status, frame.recipient);
    }
}

// Kendi mesajımızı karşı tarafta düzenler (message_edit) veya siler (message_delete).
export async function sendMessageChange(kind, recipient, msgUid, newText = "") {
    let payload = "";
    if (kind === "message_edit") {
        const pub = await getContactPubKey(recipient);
        if (!pub) return false;
        payload = await encryptMessageJS(newText, pub);
    }
    const signature = await signJS(state.privateKeyPem,
        changeSigData(kind, state.username, recipient, msgUid, payload));
    await sendFrameWithFallback({ type: kind, recipient, msg_uid: msgUid, encrypted_payload: payload, signature });
    return true;
}

// Yerel kayıtta değişikliği uygular. Yalnızca o sohbette, o göndericiye ait,
// silinmemiş metin mesajı etkilenir (başkasının mesajı değiştirilemez).
export function applyMessageChange(partner, msgUid, sender, kind, newText = "") {
    const chat = state.chats[partner];
    const m = chat && chat.messages.find(x => x.msg_uid === msgUid && x.sender === sender
                                           && !x.is_file && !x.view_once && !x.deleted);
    if (!m) return false;
    if (kind === "message_delete") {
        m.content = "";
        m.deleted = true;
        delete m.edited;
    } else {
        m.content = newText;
        m.edited = true;
        delete m.preview;
    }
    return true;
}

// Gelen düzenleme/silme. İmza ZORUNLU.
async function receiveMessageChange(kind, sender, msgUid, encryptedPayload, signature) {
    const data = changeSigData(kind, sender, state.username, msgUid, encryptedPayload);
    if (!(await verifyFrom(sender, data, signature))) {
        console.error(`[Edit] '${sender}' ${kind} imzası geçersiz/eksik — reddedildi.`);
        return false;
    }
    let newText = "";
    if (kind === "message_edit") {
        try {
            newText = await decryptMessageJS(encryptedPayload, state.privateKeyPem);
        } catch (err) {
            console.error("[Edit] Düzenleme çözülemedi:", err);
            return false;
        }
    }
    if (!applyMessageChange(sender, msgUid, sender, kind, newText)) return false;
    await persistChats();
    if (state.recipient === sender) window.dispatchEvent(new CustomEvent('messages-updated'));
    return true;
}

// ── Grup anahtarı dağıtımı (group_key_dist) — K2 ──────────────────────
// Karar kuralı desktop/ws_client.py::decide_group_key ile BİREBİR aynı (testler karşılaştırır):
//   • İmza var ama geçersiz → ret (eski anahtar korunur).
//   • Saklı anahtarın damgası varsa: yalnızca geçerli imzalı ve daha yeni damgalı
//     (keyTs > lastTs) anahtar kabul (tekrar oynatma ve v1'e düşürme reddedilir).
//   • Bu grup için henüz anahtar yok → kabul (imzasız da olur: eski istemci).
//   • Anahtar zaten var (DEĞİŞTİRME) → yalnızca geçerli imzayla kabul.
// Kurucu olma şartı yok: bugün her üye anahtarı yenileyebiliyor; üyeliği sunucu denetler.
export function decideGroupKey(hasExistingKey, hasSig, sigValid, keyTs = null, lastTs = null) {
    if (hasSig && !sigValid) return "reject";
    if (lastTs !== null && lastTs !== undefined) {
        if (keyTs === null || keyTs === undefined || !(hasSig && sigValid) || keyTs <= lastTs) return "reject";
        return "accept";
    }
    if (!hasExistingKey) return "accept";
    return (hasSig && sigValid) ? "accept" : "reject";
}

// Grup anahtarının sürüm damgası (ms) aynı depoda "ts:<grup>" anahtarıyla tutulur.
export async function getGroupKeyTs(groupId) {
    const v = await dbGet("group_keys", "ts:" + groupId);
    return Number.isInteger(v) ? v : null;
}

// Yerelde üretilen anahtarı damgasıyla saklar: max(şimdi, önceki damga + 1).
export async function saveLocalGroupKey(groupId, groupKeyHex) {
    const prev = (await getGroupKeyTs(groupId)) || 0;
    await dbSet("group_keys", groupId, groupKeyHex);
    await dbSet("group_keys", "ts:" + groupId, Math.max(Date.now(), prev + 1));
}

export async function deleteGroupKey(groupId) {
    await dbDel("group_keys", groupId);
    await dbDel("group_keys", "ts:" + groupId);
}

// Çerçevedeki key_ts: pozitif tam sayı değilse null (v1 sayılır).
export function parseKeyTs(value) {
    return (Number.isInteger(value) && value > 0) ? value : null;
}

// Grup anahtarını bir üyeye şifreli + imzalı gönderir (damga varsa gkd:v2).
export async function sendGroupKeyTo(recipient, groupId, groupKeyHex, recipientPubPem) {
    const enc = await encryptMessageJS(groupKeyHex, recipientPubPem);
    const keyTs = await getGroupKeyTs(groupId);
    const signature = await signJS(state.privateKeyPem,
        groupKeySigData(state.username, recipient, groupId, enc, keyTs));
    const frame = {
        type: "group_key_dist",
        sender: state.username,
        recipient,
        group_id: groupId,
        encrypted_payload: enc,
        signature,
        timestamp: new Date().toISOString()
    };
    if (keyTs !== null) frame.key_ts = keyTs;
    await sendFrameWithFallback(frame);
}

// Grup sohbetine kalıcı sistem mesajı ekler (ui.js renderMessages `system` bayrağını tanır).
async function addGroupSystemMessage(groupId, text) {
    if (!state.chats[groupId]) {
        state.chats[groupId] = {
            partner: groupId,
            groupName: await fetchGroupName(groupId),
            ephemeral: false,
            isGroup: true,
            messages: []
        };
    }
    state.chats[groupId].messages.push({
        sender: "",
        system: true,
        content: text,
        timestamp: new Date().toISOString(),
        read: true
    });
    await persistChats();
    if (state.recipient === groupId) window.dispatchEvent(new CustomEvent('messages-updated'));
    window.dispatchEvent(new CustomEvent('chats-updated'));
}

// Gelen grup anahtarı → "accepted" | "replaced" | "unchanged" | "rejected" | "error"
async function receiveGroupKey(sender, groupId, encPayload, signature, rawKeyTs = null) {
    if (!groupId) return "error";
    const existing = await dbGet("group_keys", groupId);
    const keyTs = parseKeyTs(rawKeyTs);
    const lastTs = existing ? await getGroupKeyTs(groupId) : null;

    let sigValid = false;
    if (signature) {
        sigValid = await verifyFrom(sender, groupKeySigData(sender, state.username, groupId, encPayload, keyTs), signature);
        if (!sigValid) {
            console.error(`[GroupKey] '${sender}' grup anahtarı imzası GEÇERSİZ — reddedildi (${groupId}).`);
            if (existing) {
                await addGroupSystemMessage(groupId, `⚠️ WARNING: Group key from '${sender}' failed signature verification and was rejected (possible impersonation). Kept previous key.`);
            } else {
                alert(`Security warning: The group key signature from '${sender}' could not be verified and was rejected.`);
            }
            return "rejected";
        }
    }

    let keyHex;
    try {
        keyHex = String(await decryptMessageJS(encPayload, state.privateKeyPem)).trim().toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(keyHex)) throw new Error("unexpected key format");
    } catch (ex) {
        console.error("Failed to decrypt group key:", ex);
        return "error";
    }

    if (existing && String(existing).toLowerCase() === keyHex) return "unchanged";

    if (decideGroupKey(!!existing, !!signature, sigValid, keyTs, lastTs) !== "accept") {
        if (lastTs !== null && signature) {
            console.error(`[GroupKey] Stale key from '${sender}' rejected (${groupId}).`);
            await addGroupSystemMessage(groupId, `⚠️ WARNING: A group key from '${sender}' was older than the current one (possible replay) and was rejected. Kept current key.`);
            return "rejected";
        }
        console.error(`[GroupKey] Unsigned key rotation from '${sender}' rejected (${groupId}).`);
        await addGroupSystemMessage(groupId, `⚠️ WARNING: '${sender}' sent an unsigned group key rotation, which was rejected. Kept previous key.`);
        return "rejected";
    }

    await dbSet("group_keys", groupId, keyHex);
    if (keyTs !== null) await dbSet("group_keys", "ts:" + groupId, keyTs);
    else await dbDel("group_keys", "ts:" + groupId);
    if (existing) {
        await addGroupSystemMessage(groupId, `🔑 '${sender}' rotated the group key.`);
        return "replaced";
    }
    console.log(`Group key received: ${groupId} (Sender: ${sender})`);
    await syncUserGroups();
    return "accepted";
}

function warnBlockedMessage(sender) {
    window.dispatchEvent(new CustomEvent('system-message', {
        detail: {
            partner: sender,
            text: `⚠️ A message from '${sender}' failed signature verification and was blocked (possible impersonation).`
        }
    }));
}

// Fetch Offline Messages
export async function fetchOfflineMessages() {
    try {
        const path = `/api/fetch_messages/${state.username}`;
        const headers = await makeAuthHeadersJS(state.username, state.privateKeyPem, "GET", path);
        const res = await fetch(`${API_URL}${path}`, { headers });
        
        if (res.status === 200) {
            const data = await res.json();
            for (let msg of data.messages) {
                // Çevrimdışı yol da canlı yolla aynı imza kontrolünden geçer; aksi halde
                // saldırgan alıcı çevrimdışıyken göndererek kontrolü atlardı.
                if (!(await verifyDirectMessage(msg.sender, msg.encrypted_payload, msg.signature || ""))) {
                    warnBlockedMessage(msg.sender);
                    continue;
                }
                try {
                    const plaintext = await decryptMessageJS(msg.encrypted_payload, state.privateKeyPem);
                    const msgObj = {
                        sender: msg.sender,
                        content: plaintext,
                        timestamp: msg.timestamp,
                        view_once: msg.view_once,
                        encrypted_payload: msg.encrypted_payload,
                        read: false
                    };
                    const uid = await verifiedMsgUid(msg.sender, msg.encrypted_payload, msg.msg_uid, msg.uid_sig);
                    if (uid) msgObj.msg_uid = uid;
                    if (!msg.view_once) {
                        const preview = await verifiedPreview(msg.sender, msg.encrypted_payload,
                            msg.encrypted_preview, msg.preview_sig, verifyFrom);
                        if (preview) msgObj.preview = preview;
                    }
                    await saveChatToLocalStorage(msg.sender, msgObj);
                } catch (decryptErr) {
                    console.error("Çevrimdışı mesaj çözülemedi:", decryptErr);
                }
            }
        }
    } catch (err) {
        console.error("Çevrimdışı mesajlar çekilemedi:", err);
    }
}

// Giriş challenge'ı yalnızca küçük harfli UUIDv4 olabilir (sunucu str(uuid4()) üretir).
// Kimlik anahtarı başka düz metinleri de imzalar ("gönderen:alıcı:yük", "hybridp2p-p2p:v2:...");
// kötü niyetli sunucu bunları challenge diye yollayıp geçerli imza elde edemesin.
export function isValidChallenge(value) {
    return typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

// Geçersiz challenge sonrası yeniden bağlanma beklemesi (ms) — sunucuyu sıkıştırmamak için uzun
const INVALID_CHALLENGE_RETRY_MS = 5 * 60 * 1000;
let challengeRejected = false;

// ── WebSocket Loop ──
export function connectWebSocket() {
    const wsUrl = `${WS_URL}/ws/${state.username}`;
    console.log("WebSocket bağlantısı kuruluyor...", wsUrl);
    
    const dot = document.getElementById("server-status-dot");
    const txt = document.getElementById("server-status-text");
    if (dot && txt) {
        dot.className = "server-status-dot offline";
        txt.innerText = "Connecting...";
    }
    
    const ws = new WebSocket(wsUrl);
    state.ws = ws;
    
    ws.onmessage = async (event) => {
        try {
            const data = JSON.parse(event.data);
            
            // 1. Challenge Response Authentication
            if (data.type === "challenge") {
                const challenge = data.challenge;
                if (!isValidChallenge(challenge)) {
                    // İmzalama yok: bağlantıyı kapat ve kullanıcıyı uyar
                    challengeRejected = true;
                    console.error("[WS Security] Server sent invalid challenge, not signed:", challenge);
                    const warn = "⚠️ Security warning: the server sent an invalid authentication challenge. Connection rejected for security; retrying in 5 minutes.";
                    window.dispatchEvent(new CustomEvent('system-message', {
                        detail: { partner: state.recipient, text: warn }
                    }));
                    const st = document.getElementById("server-status-text");
                    if (st) st.innerText = "Rejected (invalid challenge)";
                    ws.close();
                    return;
                }
                const encoder = new TextEncoder();
                const sigB64 = await signDataJS(state.privateKeyPem, encoder.encode(challenge));
                ws.send(JSON.stringify({
                    "type": "auth",
                    "signature": sigB64
                }));
            }
            
            // 2. Auth Success
            else if (data.type === "auth_result" && data.status === "success") {
                console.log("WebSocket başarıyla doğrulandı ve bağlandı!");
                const dot = document.getElementById("server-status-dot");
                const txt = document.getElementById("server-status-text");
                if (dot && txt) {
                    dot.className = "server-status-dot online";
                    txt.innerText = "Connected";
                }
            }
            
            // 3. E2E Chat Message received
            else if (data.type === "message") {
                const sender = data.sender;
                if (!(await verifyDirectMessage(sender, data.encrypted_payload, data.signature || ""))) {
                    warnBlockedMessage(sender);
                    return;
                }
                try {
                    const plaintext = await decryptMessageJS(data.encrypted_payload, state.privateKeyPem);
                    const isActive = (state.recipient === sender);

                    const msgObj = {
                        sender: sender,
                        content: plaintext,
                        timestamp: data.timestamp || new Date().toISOString(),
                        view_once: !!data.view_once,
                        encrypted_payload: data.encrypted_payload,
                        read: isActive
                    };
                    const uid = await verifiedMsgUid(sender, data.encrypted_payload, data.msg_uid, data.uid_sig);
                    if (uid) msgObj.msg_uid = uid;
                    if (!data.view_once) {
                        const preview = await verifiedPreview(sender, data.encrypted_payload,
                            data.encrypted_preview, data.preview_sig, verifyFrom);
                        if (preview) msgObj.preview = preview;
                    }

                    if (!state.chats[sender]) {
                        state.chats[sender] = { partner: sender, ephemeral: false, messages: [] };
                    }
                    const exists = state.chats[sender].messages.some(
                        m => m.timestamp === msgObj.timestamp && m.content === msgObj.content
                    );
                    if (!exists) {
                        state.chats[sender].messages.push(msgObj);
                        notifyIncoming();
                    }
                    await persistChats();
                    window.dispatchEvent(new CustomEvent('typing-updated', { detail: { partner: sender, isTyping: false } }));

                    if (isActive) {
                        window.dispatchEvent(new CustomEvent('messages-updated'));
                        sendReadReceipt(sender, msgObj.timestamp);
                    }
                    window.dispatchEvent(new CustomEvent('chats-updated'));
                } catch (decryptErr) {
                    console.error("Gelen mesaj çözülemedi:", decryptErr);
                }
            }
            
            // Kişinin E2EE profil fotoğrafı (imza zorunlu)
            else if (data.type === "avatar_update") {
                if (await receiveAvatar(data.sender, data.encrypted_payload || "", data.signature || "", verifyFrom)) {
                    window.dispatchEvent(new CustomEvent('avatars-updated'));
                }
            }

            // Karşı taraf kendi mesajını düzenledi / herkesten sildi
            else if (data.type === "message_edit" || data.type === "message_delete") {
                if (await receiveMessageChange(data.type, data.sender, data.msg_uid,
                                               data.encrypted_payload || "", data.signature || "")) {
                    window.dispatchEvent(new CustomEvent('chats-updated'));
                }
            }

            // Karşı taraf yazıyor / yazmayı bıraktı
            else if (data.type === "typing") {
                window.dispatchEvent(new CustomEvent('typing-updated', {
                    detail: { partner: data.sender, isTyping: !!data.is_typing }
                }));
            }

            // E2E Chat File Message received
            else if (data.type === "file_message") {
                const sender = data.sender;
                const fileUuid = data.file_uuid || "";
                const origName = data.original_name || "file";
                const fType = data.file_type || "document";
                const vo = !!data.view_once;
                if (!(await verifyFileMessage(sender, fileUuid, origName, fType, vo, data.signature || ""))) {
                    warnBlockedMessage(sender);
                    return;
                }
                if (!vo && isVoiceFile(origName, fType)) {
                    if (!state.chats[sender]) {
                        state.chats[sender] = { partner: sender, ephemeral: false, messages: [] };
                    }
                    if (state.chats[sender].messages.some(m => m.file_uuid === fileUuid)) return;
                    try {
                        const msgObj = await receiveVoice(sender, fileUuid, origName,
                                                          data.timestamp || new Date().toISOString());
                        state.chats[sender].messages.push(msgObj);
                        notifyIncoming();
                        await persistChats();
                        window.dispatchEvent(new CustomEvent('typing-updated', { detail: { partner: sender, isTyping: false } }));
                        if (state.recipient === sender) {
                            window.dispatchEvent(new CustomEvent('messages-updated'));
                            sendReadReceipt(sender, msgObj.timestamp);
                        }
                        window.dispatchEvent(new CustomEvent('chats-updated'));
                    } catch (err) {
                        console.error(`[Voice] Failed to receive voice message from '${sender}':`, err);
                        window.dispatchEvent(new CustomEvent('system-message', {
                            detail: { partner: sender, text: `⚠️ Failed to receive voice message from '${sender}'.` }
                        }));
                    }
                    return;
                }

                const isActive = (state.recipient === sender);

                const msgObj = {
                    sender: sender,
                    is_file: true,
                    file_uuid: fileUuid,
                    original_name: origName,
                    file_type: fType,
                    view_once: vo,
                    timestamp: data.timestamp || new Date().toISOString(),
                    content: "[File: " + origName + "]",
                    read: isActive
                };
                
                if (!state.chats[sender]) {
                    state.chats[sender] = { partner: sender, ephemeral: false, messages: [] };
                }
                
                const exists = state.chats[sender].messages.some(
                    m => m.is_file && m.file_uuid === fileUuid
                );
                if (!exists) {
                    state.chats[sender].messages.push(msgObj);
                    notifyIncoming();
                }
                await persistChats();
                
                if (isActive) {
                    window.dispatchEvent(new CustomEvent('messages-updated'));
                    sendReadReceipt(sender, msgObj.timestamp);
                }
                window.dispatchEvent(new CustomEvent('chats-updated'));
            }

            // 4. Ephemeral toggle received from partner
            else if (data.type === "ephemeral_toggle") {
                const sender = data.sender;
                const newEphemeral = !!data.ephemeral;
                if (!state.chats[sender]) {
                    state.chats[sender] = { partner: sender, ephemeral: false, messages: [] };
                }
                state.chats[sender].ephemeral = newEphemeral;
                await persistChats();
                // If this is the active chat, sync button + show system msg
                if (state.recipient === sender) {
                    state.ephemeral = newEphemeral;
                    window.dispatchEvent(new CustomEvent('ephemeral-status-synced', { detail: { partner: sender, ephemeral: newEphemeral } }));
                    window.dispatchEvent(new CustomEvent('system-message', {
                        detail: {
                            partner: sender,
                            text: newEphemeral
                                ? `🔒 ${sender} turned ON ephemeral mode — messages will not be saved`
                                : `💾 ${sender} turned OFF ephemeral mode — message history is now saved`
                        }
                    }));
                }
            }

            // 5. Delivery Status Ack
            else if (data.type === "delivery_ack") {
                console.log("Delivery ack:", data);
                showDeliveryProblem(data.status, data.recipient);
            }

            // Sunucu bir çerçeveyi reddetti (boyut, hız sınırı, bozuk JSON)
            else if (data.type === "error") {
                console.warn("Server rejected a frame:", data.code, data.message || "");
                showDeliveryProblem(data.code, null);
            }
            
            // 6. Read Receipt received
            else if (data.type === "read_receipt") {
                const sender = data.sender;
                const timestamp = data.timestamp;
                console.log(`Received read receipt from ${sender} for timestamp ${timestamp}`);
                
                if (state.chats[sender]) {
                    const maxMs = Date.parse(timestamp);
                    state.chats[sender].messages.forEach(m => {
                        if (m.sender === state.username && !m.read) {
                            const mMs = Date.parse(m.timestamp);
                            if (m.timestamp === timestamp || (!Number.isNaN(maxMs) && !Number.isNaN(mMs) && mMs <= maxMs)) {
                                m.read = true;
                            }
                        }
                    });
                    await persistChats();
                    if (state.recipient === sender) {
                        window.dispatchEvent(new CustomEvent('messages-updated'));
                    }
                }
            }
            
            // Group Key Distribution
            else if (data.type === "group_key_dist") {
                // İmza + değiştirme kuralı receiveGroupKey/decideGroupKey'de (K2)
                await receiveGroupKey(data.sender, data.group_id, data.encrypted_payload || "",
                                      data.signature || "", data.key_ts ?? null);
            }
            
            // Group Message received
            else if (data.type === "group_message") {
                const sender = data.sender;
                const groupId = data.group_id;
                const encPayload = data.encrypted_payload;
                const sig = data.signature;
                const timestamp = data.timestamp || new Date().toISOString();
                const isActive = (state.recipient === groupId);
                
                // Verify sender's signature
                let verified = false;
                const senderPubKey = await getContactPubKey(sender);
                if (senderPubKey && sig) {
                    try {
                        const dataToVerify = new TextEncoder().encode(sender + ":" + groupId + ":" + encPayload);
                        verified = await verifySignatureJS(senderPubKey, sig, dataToVerify);
                    } catch (sigErr) {
                        console.error("Grup mesajı imza doğrulama hatası:", sigErr);
                    }
                }
                
                if (!verified) {
                    console.error(`ERROR: Group signature verification failed for '${sender}'!`);
                    if (isActive) {
                        window.dispatchEvent(new CustomEvent('system-message', {
                            detail: {
                                partner: groupId,
                                text: `⚠️ WARNING: Could not verify identity of '${sender}' (possible impersonation)!`
                            }
                        }));
                    }
                    return;
                }
                
                // Decrypt symmetric group message
                const groupKeyHex = await dbGet("group_keys", groupId);
                if (groupKeyHex) {
                    try {
                        const plaintext = await decryptSymmetricJS(encPayload, groupKeyHex);
                        if (sender !== state.username) notifyIncoming();
                        
                        const msgObj = {
                            sender: sender,
                            content: plaintext,
                            timestamp: timestamp,
                            read: isActive
                        };
                        
                        if (!state.chats[groupId]) {
                            const groupName = await fetchGroupName(groupId);
                            state.chats[groupId] = {
                                partner: groupId,
                                groupName: groupName,
                                ephemeral: false,
                                isGroup: true,
                                messages: []
                            };
                        }
                        
                        const exists = state.chats[groupId].messages.some(
                            m => m.timestamp === msgObj.timestamp && m.content === msgObj.content
                        );
                        if (!exists) state.chats[groupId].messages.push(msgObj);
                        await persistChats();
                        
                        if (isActive) {
                            window.dispatchEvent(new CustomEvent('messages-updated'));
                        }
                        window.dispatchEvent(new CustomEvent('chats-updated'));
                    } catch (decEx) {
                        console.error("Grup mesajı deşifre edilemedi:", decEx);
                    }
                } else {
                    console.warn(`Grup anahtarı bulunamadı: ${groupId}. Lütfen kurucudan anahtarı yenilemesini isteyin.`);
                }
            }

            // 7. VoIP: Incoming call offer
            else if (data.type === "call_offer") {
                handleIncomingCallOffer(data);
            }

            // 8. VoIP: Call answer (we are the caller, received callee's answer)
            else if (data.type === "call_answer") {
                handleCallAnswer(data);
            }

            // 9. VoIP: Call rejected / busy / timeout / unavailable
            else if (data.type === "call_reject") {
                handleCallRejected(data);
            }

            // 10. VoIP: Remote party ended the call
            else if (data.type === "call_end") {
                handleCallEnded(data);
            }

            // 11. VoIP: ICE candidate from remote peer
            else if (data.type === "ice_candidate") {
                handleIceCandidate(data);
            }
        } catch (e) {
            console.error("WS mesaj işleme hatası:", e);
        }
    };

    ws.onclose = (event) => {
        const dot = document.getElementById("server-status-dot");
        const txt = document.getElementById("server-status-text");
        if (challengeRejected) {
            // Geçersiz challenge: sunucuyu sıkıştırmamak için uzun bekle
            challengeRejected = false;
            console.warn("WebSocket güvenlik nedeniyle kapatıldı. 5 dk sonra yeniden denenecek.");
            if (dot) dot.className = "server-status-dot offline";
            setTimeout(connectWebSocket, INVALID_CHALLENGE_RETRY_MS);
            return;
        }
        console.log("WebSocket bağlantısı kesildi. Reconnecting in 3s...");
        if (dot && txt) {
            dot.className = "server-status-dot offline";
            txt.innerText = "Disconnected";
        }
        setTimeout(connectWebSocket, 3000);
    };

    ws.onerror = (err) => {
        console.error("WebSocket Hatası:", err);
        const dot = document.getElementById("server-status-dot");
        const txt = document.getElementById("server-status-text");
        if (dot && txt) {
            dot.className = "server-status-dot offline";
            txt.innerText = "Error";
        }
    };
}
