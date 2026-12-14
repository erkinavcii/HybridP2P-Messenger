// static/js/ui.js

import { state, API_URL } from './state.js';
import { escapeHtml, imageMime } from './safe.js';
export { escapeHtml };
import {
    arrayBufferToBase64,
    decryptMessageJS,
    decryptBytesJS,
    encryptBytesJS,
    encryptSymmetricJS,
    signDataJS,
    signDirectMessageJS,
    signFileMessageJS,
    encryptMessageJS,
    makeAuthHeadersJS,
    uidSigData
} from './crypto.js';
import {
    persistChats,
    saveChatToLocalStorage,
    dbGet,
    getContactPubKey,
    fetchGroupName
} from './db.js';
import { avatarInnerHtml, maybeSendAvatar, forgetAvatar } from './avatar.js';
import {
    audioUrl, fmtDuration, isRecording, startRecording, stopRecording, cancelRecording, sendVoice, MAX_SECONDS
} from './voice.js';
import { domainOf } from './linkpreview.js';
import { getFingerprintJS } from './crypto.js';
import { listContacts, deleteContact } from './db.js';
import {
    sendReadReceipt,
    queryUserPresence,
    sendFrameWithFallback,
    sendMessageChange,
    applyMessageChange
} from './ws.js';

// DOM Selectors
const inboxList = document.getElementById("inbox-list");
const chatBody = document.getElementById("chat-body");
const messageInput = document.getElementById("message-input");
const fileInput = document.getElementById("file-input");
const attachBtn = document.getElementById("attach-btn");
const stagedFileContainer = document.getElementById("staged-file-container");
const stagedFileName = document.getElementById("staged-file-name");
const stagedFileSize = document.getElementById("staged-file-size");
const uploadProgressContainer = document.getElementById("upload-progress-container");
const uploadProgressBar = document.getElementById("upload-progress-bar");
const uploadStatusText = document.getElementById("upload-status-text");
const uploadPercentageText = document.getElementById("upload-percentage-text");
const chatPartnerName = document.getElementById("chat-partner-name");
const chatPartnerStatus = document.getElementById("chat-partner-status");
const statusLabel = document.getElementById("status-label");
const emptyChatState = document.getElementById("empty-chat-state");
const activeChat = document.getElementById("active-chat");

const audioCallBtn = document.getElementById("audio-call-btn");
const videoCallBtn = document.getElementById("video-call-btn");
const ephemeralBtn = document.getElementById("ephemeral-btn");
const viewOnceBtn = document.getElementById("view-once-btn");
const groupInfoBtn = document.getElementById("group-info-btn");
const groupRekeyBtn = document.getElementById("group-rekey-btn");
const leaveGroupBtn = document.getElementById("leave-group-btn");

// File formatting helpers
export function formatBytes(bytes) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

export function guessFileType(filename) {
    const ext = filename.split('.').pop().toLowerCase();
    const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg'];
    const videoExts = ['mp4', 'webm', 'ogg', 'mov', 'avi', 'mkv'];
    const audioExts = ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac'];
    
    if (imageExts.includes(ext)) return 'image';
    if (videoExts.includes(ext)) return 'video';
    if (audioExts.includes(ext)) return 'audio';
    return 'document';
}

export function getFileIconEmoji(fileType) {
    if (fileType === "image") return "🖼️";
    if (fileType === "video") return "🎥";
    if (fileType === "audio") return "🎵";
    return "📄";
}

// Format ISO timestamp to HH:MM
export function formatTime(isoStr) {
    try {
        const date = new Date(isoStr);
        return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
        return "";
    }
}

// Append system/status message
export function appendSystemMessage(partner, text) {
    if (state.recipient !== partner) return;
    const el = document.createElement("div");
    el.className = "msg-container system";
    // textContent: gönderen adı / hata metni içindeki HTML asla yorumlanmaz
    const bubble = document.createElement("div");
    bubble.className = "msg-system-bubble";
    bubble.textContent = String(text ?? "");
    el.appendChild(bubble);
    chatBody.appendChild(el);
    chatBody.scrollTop = chatBody.scrollHeight;
}

// ── "yazıyor…" göstergesi: karşı tarafın sinyali 6 sn içinde yenilenmezse kaybolur ──
const TYPING_EXPIRE_MS = 6000;
let typingTimer = null;

export function showTyping(partner, isTyping) {
    if (state.recipient !== partner || state.isGroup) return;
    clearTimeout(typingTimer);
    statusLabel.classList.toggle("typing-label", !!isTyping);
    if (isTyping) {
        statusLabel.dataset.prev = statusLabel.dataset.prev || statusLabel.innerText;
        statusLabel.innerText = "typing…";
        typingTimer = setTimeout(() => showTyping(partner, false), TYPING_EXPIRE_MS);
    } else if (statusLabel.dataset.prev) {
        statusLabel.innerText = statusLabel.dataset.prev;
        delete statusLabel.dataset.prev;
    }
}

// Set online presence UI
export function setPresenceUI(partner, isOnline) {
    if (state.recipient !== partner) return;
    const dot = chatPartnerStatus.querySelector(".status-dot");
    
    dot.className = "status-dot";
    dot.classList.add(isOnline ? "online" : "offline");
    const label = isOnline ? "Online" : "Offline";
    // "yazıyor…" görünürken durum yazısını ezme; gösterge bitince geri gelsin
    if (statusLabel.dataset.prev) statusLabel.dataset.prev = label;
    else statusLabel.innerText = label;
}

// Render Inbox / Chat Tile List
export function renderInbox(query = "") {
    if (!inboxList) return;
    inboxList.innerHTML = "";
    const queryClean = query.trim().toLowerCase();
    
    const chatEntries = Object.values(state.chats);
    
    if (chatEntries.length === 0) {
        inboxList.innerHTML = `
            <div class="empty-inbox">
                <div class="empty-inbox-icon">💬</div>
                <span>No chats yet</span>
                <span style="font-size:10px;">Click '+' button to start a new chat.</span>
            </div>
        `;
        return;
    }

    // Filter chats if search query is active
    let filteredChats = chatEntries;
    let filteredMsgs = [];
    
    if (queryClean) {
        filteredChats = chatEntries.filter(c => c.partner.includes(queryClean));
        
        // Global Message text search
        for (let c of chatEntries) {
            const matches = c.messages.filter(m => m.content && m.content.toLowerCase().includes(queryClean)
                                                   && !m.view_once && !m.is_voice && !m.deleted);
            for (let m of matches) {
                filteredMsgs.push({ partner: c.partner, msg: m });
            }
        }
    }

    // Render matching Chats section
    if (queryClean && filteredChats.length > 0) {
        const header = document.createElement("div");
        header.className = "list-section-header";
        header.innerText = "CHATS";
        inboxList.appendChild(header);
    }

    filteredChats.forEach(c => {
        const lastMsgObj = c.messages[c.messages.length - 1];
        let snippet = lastMsgObj ? lastMsgObj.content : "No messages yet";
        if (lastMsgObj && lastMsgObj.view_once) snippet = "👁 View-once message";
        if (lastMsgObj && lastMsgObj.deleted) snippet = "🚫 This message was deleted";
        
        if (snippet && snippet.length > 30) snippet = snippet.substring(0, 27) + "...";
        
        const timeStr = lastMsgObj ? formatTime(lastMsgObj.timestamp) : "";
        
        // Calculate unread count
        const unreadCount = c.messages.filter(m => m.sender !== state.username && !m.read).length;
        
        const activeClass = state.recipient === c.partner ? "active" : "";
        const tile = document.createElement("div");
        tile.className = `chat-tile ${activeClass}`;
        
        // Grup adı serbest metin: HTML olarak basılmadan önce kaçışlanmalı
        const rawName = c.isGroup ? (c.groupName || c.partner) : c.partner;
        const displayName = escapeHtml(rawName);
        // Önce kısalt, sonra kaçışla (varlık ifadesi ortadan kesilmesin)
        const avatarText = escapeHtml(rawName.substring(0, 2).toUpperCase());
        const avatarHtml = c.isGroup ? avatarText : avatarInnerHtml(c.partner, avatarText);

        tile.innerHTML = `
            <div class="avatar ${c.isGroup ? 'group' : ''}">${avatarHtml}</div>
            <div class="chat-tile-content">
                <div class="chat-tile-header">
                    <span class="chat-tile-name">${displayName}</span>
                    <span class="chat-tile-time ${unreadCount > 0 ? 'unread' : ''}">${timeStr}</span>
                </div>
                <div class="chat-tile-footer">
                    <span class="chat-tile-lastmsg">${escapeHtml(snippet || "")}</span>
                    ${unreadCount > 0 ? `<span class="badge">${unreadCount}</span>` : ""}
                </div>
            </div>
        `;
        
        tile.addEventListener("click", async () => {
            if (c.isGroup) {
                await selectChat(c.partner, null, true);
            } else {
                // Fetch partner public key first
                try {
                    const path = `/api/public_key/${c.partner}`;
                    const headers = await makeAuthHeadersJS(state.username, state.privateKeyPem, "GET", path);
                    const res = await fetch(`${API_URL}${path}`, { headers });
                    if (res.status === 200) {
                        const data = await res.json();
                        selectChat(c.partner, data.public_key, false);
                    }
                } catch (err) {
                    console.error(err);
                }
            }
        });
        
        inboxList.appendChild(tile);
    });

    // Render matching Messages section
    if (queryClean && filteredMsgs.length > 0) {
        const header = document.createElement("div");
        header.className = "list-section-header";
        header.innerText = "MESSAGES";
        inboxList.appendChild(header);

        filteredMsgs.forEach(item => {
            let snippet = item.msg.content;
            if (snippet.length > 35) snippet = snippet.substring(0, 32) + "...";
            const timeStr = formatTime(item.msg.timestamp);

            const tile = document.createElement("div");
            tile.className = "chat-tile";
            tile.innerHTML = `
                <div class="avatar" style="width:32px; height:32px; font-size:12px;">${escapeHtml(item.partner.substring(0, 2).toUpperCase())}</div>
                <div class="chat-tile-content">
                    <div class="chat-tile-header">
                        <span class="chat-tile-name" style="font-size:13px;">${escapeHtml(item.partner)}</span>
                        <span class="chat-tile-time">${timeStr}</span>
                    </div>
                    <span class="chat-tile-lastmsg" style="font-size:11px;">${escapeHtml(item.msg.sender === state.username ? 'Me' : item.msg.sender)}: ${escapeHtml(snippet)}</span>
                </div>
            `;

            tile.addEventListener("click", async () => {
                try {
                    const path = `/api/public_key/${item.partner}`;
                    const headers = await makeAuthHeadersJS(state.username, state.privateKeyPem, "GET", path);
                    const res = await fetch(`${API_URL}${path}`, { headers });
                    if (res.status === 200) {
                        const data = await res.json();
                        const globalSearch = document.getElementById("global-search-input");
                        if (globalSearch) globalSearch.value = "";
                        selectChat(item.partner, data.public_key);
                    }
                } catch (err) {
                    console.error(err);
                }
            });

            inboxList.appendChild(tile);
        });
    }
}

// Select active chat session
export function closeMobileChat() {
    const cs = document.getElementById("chat-screen");
    if (cs) cs.classList.remove("mobile-chat-open");
}

export async function selectChat(partner, publicKeyPem, isGroup = false) {
    if (isRecording()) { cancelRecording(); setRecordingUi(false); }
// Önceki sohbetten kalan "yazıyor…" göstergesini temizle
    clearTimeout(typingTimer);
    statusLabel.classList.remove("typing-label");
    delete statusLabel.dataset.prev;
    state.recipient = partner;
    state.recipientPubKey = publicKeyPem;
    state.isGroup = isGroup;
    
    // Mark all messages in this chat as read
    if (state.chats[partner]) {
        state.chats[partner].messages.forEach(m => m.read = true);
        persistChats();
        
        // Trigger read receipt for the latest received message
        if (!isGroup) {
            const receivedMsgs = state.chats[partner].messages.filter(m => m.sender !== state.username);
            if (receivedMsgs.length > 0) {
                const latestMsg = receivedMsgs[receivedMsgs.length - 1];
                sendReadReceipt(partner, latestMsg.timestamp);
            }
        }
    }
    
    // Sync ephemeral button visual state with this chat's setting
    const chatEphemeral = state.chats[partner] ? state.chats[partner].ephemeral : false;
    state.ephemeral = chatEphemeral;
    
    if (isGroup) {
        audioCallBtn.classList.add("hidden");
        videoCallBtn.classList.add("hidden");
        ephemeralBtn.classList.add("hidden");
        viewOnceBtn.classList.add("hidden");
        attachBtn.classList.add("hidden");
        if (voiceBtn) voiceBtn.classList.add("hidden");
        if (groupInfoBtn) groupInfoBtn.classList.remove("hidden");
        groupRekeyBtn.classList.remove("hidden");
        leaveGroupBtn.classList.remove("hidden");
    } else {
        audioCallBtn.classList.remove("hidden");
        videoCallBtn.classList.remove("hidden");
        ephemeralBtn.classList.remove("hidden");
        viewOnceBtn.classList.remove("hidden");
        attachBtn.classList.remove("hidden");
        if (voiceBtn) voiceBtn.classList.remove("hidden");
        if (groupInfoBtn) groupInfoBtn.classList.add("hidden");
        groupRekeyBtn.classList.add("hidden");
        leaveGroupBtn.classList.add("hidden");
        
        if (chatEphemeral) {
            ephemeralBtn.classList.add("ephemeral-active");
            ephemeralBtn.title = "Ephemeral Mode ON (chat history not saved)";
        } else {
            ephemeralBtn.classList.remove("ephemeral-active");
            ephemeralBtn.title = "Ephemeral Mode (Don't save chat history)";
        }
    }

    emptyChatState.classList.add("hidden");
    activeChat.classList.remove("hidden");
    const cs = document.getElementById("chat-screen");
    if (cs) cs.classList.add("mobile-chat-open");
    
    const chatObj = state.chats[partner];
    const displayName = (isGroup && chatObj) ? chatObj.groupName : partner;
    chatPartnerName.innerText = displayName;
    renderChatHeaderAvatar();

    if (isGroup) {
        document.getElementById("chat-avatar").classList.add("group");
    } else {
        document.getElementById("chat-avatar").classList.remove("group");
    }

    renderMessages();
    renderInbox();
    // Karşı taraf avatarımızın güncel sürümünü almadıysa şimdi gönder (masaüstündeki gibi)
    if (!isGroup) maybeSendAvatar(partner, sendFrameWithFallback);

    // Set online indicator dynamically
    const statusDot = chatPartnerStatus.querySelector(".status-dot");
    if (isGroup) {
        chatPartnerStatus.style.visibility = "visible";
        if (statusDot) statusDot.style.backgroundColor = "var(--accent-color)";
        statusLabel.innerText = "End-to-end encrypted group";
    } else {
        chatPartnerStatus.style.visibility = "visible";
        if (statusDot) statusDot.style.backgroundColor = "";
        queryUserPresence(partner);
    }
}

// ── Tarih ayırıcı ("Today" / "Yesterday" / "6 October 2026"), yerel saate göre ──
const EN_MONTHS = ["January", "February", "March", "April", "May", "June", "July",
                   "August", "September", "October", "November", "December"];

function dayKey(isoStr) {
    const d = new Date(isoStr);
    if (isNaN(d)) return null;
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

export function formatDayLabel(isoStr, now = new Date()) {
    const d = new Date(isoStr);
    const key = dayKey(isoStr);
    if (key === dayKey(now.toISOString())) return "Today";
    const y = new Date(now); y.setDate(now.getDate() - 1);
    if (key === dayKey(y.toISOString())) return "Yesterday";
    const yearPart = d.getFullYear() !== now.getFullYear() ? ` ${d.getFullYear()}` : "";
    return `${d.getDate()} ${EN_MONTHS[d.getMonth()]}${yearPart}`;
}

// Sohbet başlığındaki avatar (foto varsa foto, yoksa baş harfler)
export function renderChatHeaderAvatar() {
    const el = document.getElementById("chat-avatar");
    if (!el || !state.recipient) return;
    const chatObj = state.chats[state.recipient];
    const name = (state.isGroup && chatObj) ? (chatObj.groupName || state.recipient) : state.recipient;
    const initials = escapeHtml(name.substring(0, 2).toUpperCase());
    el.innerHTML = state.isGroup ? initials : avatarInnerHtml(state.recipient, initials);
}

// ── Kişi rehberi ──
const contactsModal = document.getElementById("contacts-modal");
const contactsList = document.getElementById("contacts-list");
const contactsSearch = document.getElementById("contacts-search");

export async function openContactsDialog() {
    if (!contactsModal) return;
    contactsSearch.value = "";
    await renderContacts();
    contactsModal.classList.add("active");
    contactsSearch.focus();
}

async function renderContacts() {
    const q = contactsSearch.value.trim().toLowerCase();
    const contacts = (await listContacts()).filter(c => !q || c.username.includes(q));
    contactsList.innerHTML = "";
    if (contacts.length === 0) {
        contactsList.innerHTML = `<div class="contacts-empty">${q ? "No matching contacts." : "Your contacts list is empty. Contacts appear here when you start a chat."}</div>`;
        return;
    }
    for (const c of contacts) {
        const fp = c.publicKey ? await getFingerprintJS(c.publicKey) : "";
        const row = document.createElement("div");
        row.className = "contact-row";
        const initials = escapeHtml(c.username.substring(0, 2).toUpperCase());
        row.innerHTML = `
            <div class="avatar" style="width:36px; height:36px; font-size:13px;">${avatarInnerHtml(c.username, initials)}</div>
            <div class="contact-info">
                <span class="contact-name">${escapeHtml(c.username)}</span>
                <span class="contact-fp" title="${escapeHtml(fp)}">${escapeHtml(fp)}</span>
            </div>
            <div class="contact-actions">
                <button class="action-icon-btn" data-act="chat" title="Open chat">
                    <svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"/></svg>
                </button>
                <button class="action-icon-btn" data-act="copy" title="Copy fingerprint">
                    <svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>
                </button>
                <button class="action-icon-btn" data-act="delete" title="Remove contact" style="color: var(--danger);">
                    <svg width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>
                </button>
            </div>`;
        row.querySelector('[data-act="chat"]').addEventListener("click", () => {
            contactsModal.classList.remove("active");
            selectChat(c.username, c.publicKey, false);
        });
        row.querySelector('[data-act="copy"]').addEventListener("click", (e) => {
            navigator.clipboard.writeText(fp).then(() => { e.currentTarget.textContent = "✓"; });
        });
        row.querySelector('[data-act="delete"]').addEventListener("click", async () => {
            if (!confirm(`Remove '${c.username}' from contacts? Chat history is kept; if you message again, you will need to re-verify their key.`)) return;
            await deleteContact(c.username);
            forgetAvatar(c.username);
            await renderContacts();
            renderInbox();
        });
        contactsList.appendChild(row);
    }
}

if (contactsModal) {
    contactsSearch.addEventListener("input", renderContacts);
    document.getElementById("contacts-close-btn").addEventListener("click", () => contactsModal.classList.remove("active"));
}

// Render message balloons in chat window
export function renderMessages() {
    if (!chatBody) return;
    chatBody.innerHTML = "";
    const chatObj = state.chats[state.recipient];
    if (!chatObj) return;
    
    // Zaman damgasına göre sırala (geç gelen eski mesaj sona düşmesin). Özgün
    // indeks korunur: dosya/tek görünümlük düğmeleri chatObj.messages[idx]'e bağlı.
    const ordered = chatObj.messages
        .map((m, idx) => ({ m, idx }))
        .sort((a, b) => ((Date.parse(a.m.timestamp) || 0) - (Date.parse(b.m.timestamp) || 0)) || (a.idx - b.idx));

    let lastDay = null;
    ordered.forEach(({ m, idx }) => {
        const day = dayKey(m.timestamp);
        if (day && day !== lastDay) {
            const sep = document.createElement("div");
            sep.className = "date-separator";
            sep.innerHTML = `<span>${formatDayLabel(m.timestamp)}</span>`;
            chatBody.appendChild(sep);
            lastDay = day;
        }
        // Kalıcı sistem mesajı (örn. grup anahtarı yenilendi — K2): textContent, HTML yorumlanmaz
        if (m.system) {
            const sysEl = document.createElement("div");
            sysEl.className = "msg-container system";
            const sysBubble = document.createElement("div");
            sysBubble.className = "msg-system-bubble";
            sysBubble.textContent = String(m.content ?? "");
            sysEl.appendChild(sysBubble);
            chatBody.appendChild(sysEl);
            return;
        }
        const container = document.createElement("div");
        const isMe = m.sender === state.username;
        container.className = `msg-container ${isMe ? 'me' : 'other'}`;
        
        let textNodeHtml = "";
        
        if (m.is_voice) {
            textNodeHtml = `
                <div class="voice-bubble">
                    <span class="voice-icon">🎤</span>
                    <audio controls preload="metadata" data-voice-id="${escapeHtml(m.file_uuid)}"
                           data-voice-name="${escapeHtml(m.original_name)}"></audio>
                    <span class="voice-dur">${fmtDuration(m.duration)}</span>
                </div>`;
        } else if (m.is_file) {
            const isViewOnce = m.view_once;
            const icon = getFileIconEmoji(m.file_type);
            
            let actionBtnHtml = "";
            if (isViewOnce) {
                if (m.opened) {
                    actionBtnHtml = `<span style="font-size: 11px; color: var(--text-muted);">Opened</span>`;
                } else {
                    actionBtnHtml = `
                        <button class="action-icon-btn" data-action="download" data-partner="${escapeHtml(state.recipient)}" data-idx="${idx}" style="color: var(--danger);" title="View Once file">
                            👁️
                        </button>`;
                }
            } else {
                actionBtnHtml = `
                    <button class="action-icon-btn" data-action="download" data-partner="${escapeHtml(state.recipient)}" data-idx="${idx}" style="color: var(--accent-hover);" title="Download & Decrypt">
                        📥
                    </button>`;
            }
            
            let imgDisplayHtml = "";
            if (m.decrypted_data_url) {
                imgDisplayHtml = `
                    <div style="margin-top: 8px; max-width: 100%; border-radius: 8px; overflow: hidden; border: 1px solid var(--border-color);">
                        <img src="${escapeHtml(m.decrypted_data_url)}" style="max-width: 100%; max-height: 200px; display: block; margin: 0 auto;" />
                    </div>
                `;
            }
            
            let statusLabelHtml = m.status_label || (isViewOnce ? "View-Once File" : "Encrypted File");
            
            textNodeHtml = `
                <div style="display: flex; flex-direction: column; gap: 4px;">
                    ${isViewOnce ? `<div style="display: flex; align-items: center; gap: 4px; font-size: 10px; color: var(--danger); font-weight: bold;">🛡️ View-once file</div>` : ""}
                    <div style="display: flex; align-items: center; gap: 10px; background-color: rgba(0,0,0,0.12); padding: 8px 12px; border-radius: 8px; border: 1px solid var(--subtle-border); min-width: 220px;">
                        <span style="font-size: 24px;">${icon}</span>
                        <div style="display: flex; flex-direction: column; flex: 1; min-width: 0;">
                            <span style="font-size: 12px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: inherit;" title="${escapeHtml(m.original_name)}">${escapeHtml(m.original_name)}</span>
                            <span id="file-status-${idx}" style="font-size: 10px; color: var(--text-muted);">${statusLabelHtml}</span>
                        </div>
                        <div id="file-action-${idx}">
                            ${actionBtnHtml}
                        </div>
                    </div>
                    ${imgDisplayHtml}
                </div>
            `;
        } else if (m.view_once) {
            if (m.opened) {
                textNodeHtml = `<span class="view-once-placeholder" style="color:var(--text-muted); cursor:default;">👁 Opened view-once message</span>`;
            } else {
                textNodeHtml = `
                    <div class="view-once-placeholder" data-action="view-once" data-partner="${escapeHtml(state.recipient)}" data-idx="${idx}">
                        🛡️ <span>View Once Message (Tap to decrypt)</span>
                    </div>
                `;
            }
        } else if (m.deleted) {
            textNodeHtml = `<span class="msg-deleted">🚫 This message was deleted</span>`;
        } else {
            textNodeHtml = linkPreviewCardHtml(m.preview) + `<span class="msg-text">${escapeHtml(m.content || "")}</span>`;
        }

        // Düzenle/sil menüsü: yalnızca kendi, kimlikli, kalıcı birebir metin mesajları
        // (masaüstüyle aynı kapsam: grup, tek görünümlük ve ephemeral sohbet hariç)
        const actionable = isMe && m.msg_uid && !m.is_file && !m.view_once && !m.deleted
                           && !state.isGroup && !state.ephemeral;

        container.innerHTML = `
            <div class="msg-bubble ${m.opened ? 'view-once-decrypted' : ''} ${m.deleted ? 'deleted' : ''}">
                ${state.isGroup && !isMe ? `<span class="msg-sender">${escapeHtml(m.sender)}</span>` : ""}
                ${textNodeHtml}
                <div class="msg-meta">
                    ${m.edited && !m.deleted ? `<span class="msg-edited">edited</span>` : ""}
                    <span class="msg-time">${formatTime(m.timestamp)}</span>
                    ${isMe ? `<span class="msg-status-tick ${m.read ? 'read' : ''}">${m.read ? '✓✓' : '✓'}</span>` : ""}
                    ${actionable ? `<button class="msg-actions-btn" title="Edit / delete" data-action="msg-actions" data-idx="${idx}">⋮</button>` : ""}
                </div>
            </div>
        `;
        chatBody.appendChild(container);
    });
    
    hydrateVoiceBubbles();

    // Scroll to bottom
    chatBody.scrollTop = chatBody.scrollHeight;
}

// Sesli mesaj oynatıcılarına yerel (şifresi çözülmüş) ses verisini bağla
async function hydrateVoiceBubbles() {
    for (const el of chatBody.querySelectorAll("audio[data-voice-id]")) {
        const url = await audioUrl(el.dataset.voiceId, el.dataset.voiceName);
        if (url) el.src = url;
        else el.closest(".voice-bubble").classList.add("voice-missing");
    }
}

// Gönderenin ürettiği, doğrulanmış ve temizlenmiş önizleme. Resim zaten yerelde
// (şifreli gelmiş); görüntülemek için siteye istek atılmaz.
function linkPreviewCardHtml(p) {
    if (!p || !p.url) return "";
    const img = p.image ? `<img class="lp-img" src="data:image/jpeg;base64,${escapeHtml(p.image)}" alt="">` : "";
    return `
        <a class="link-preview" href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer nofollow"
           title="${escapeHtml(p.url)}">
            ${img}
            <span class="lp-domain">${escapeHtml(domainOf(p.url))}</span>
            ${p.title ? `<span class="lp-title">${escapeHtml(p.title)}</span>` : ""}
            ${p.description ? `<span class="lp-desc">${escapeHtml(p.description)}</span>` : ""}
        </a>`;
}

// ── Sesli mesaj kaydı ──
const voiceBtn = document.getElementById("voice-btn");
const recordingBar = document.getElementById("recording-bar");
const recordingTime = document.getElementById("recording-time");
let recordingTick = null;

function setRecordingUi(on) {
    recordingBar.classList.toggle("hidden", !on);
    voiceBtn.classList.toggle("recording", on);
    voiceBtn.title = on ? "Finish and send recording" : "Record voice message";
    clearInterval(recordingTick);
    if (on) {
        const t0 = Date.now();
        recordingTime.innerText = "0:00";
        recordingTick = setInterval(() => {
            recordingTime.innerText = `${fmtDuration((Date.now() - t0) / 1000)} / ${fmtDuration(MAX_SECONDS)}`;
        }, 250);
    }
}

async function finishVoiceRecording() {
    const target = state.recipient;
    const pub = state.recipientPubKey;
    setRecordingUi(false);
    const rec = await stopRecording();
    if (!rec) {
        appendSystemMessage(target, "Voice message too short, not sent.");
        return;
    }
    try {
        const msgObj = await sendVoice(target, pub, rec, sendFrameWithFallback);
        await saveChatToLocalStorage(target, msgObj);
        renderMessages();
        renderInbox();
    } catch (err) {
        console.error("Failed to send voice message:", err);
        appendSystemMessage(target, "⚠️ Failed to send voice message: " + err.message);
    }
}

if (voiceBtn) {
    voiceBtn.addEventListener("click", async () => {
        if (!state.recipient || state.isGroup) return;
        if (isRecording()) {
            await finishVoiceRecording();
            return;
        }
        try {
            await startRecording(() => finishVoiceRecording());
            setRecordingUi(true);
        } catch (err) {
            alert("Microphone unavailable: " + err.message);
        }
    });
    document.getElementById("recording-cancel-btn").addEventListener("click", () => {
        cancelRecording();
        setRecordingUi(false);
    });
}

// View-once message handler
export async function openViewOnceMessage(element, partner, msgIndex) {
    const chatObj = state.chats[partner];
    if (!chatObj) return;
    const msg = chatObj.messages[msgIndex];
    if (!msg || msg.opened) return;

    try {
        const plaintext = await decryptMessageJS(msg.encrypted_payload, state.privateKeyPem);
        
        const modal = document.getElementById("view-once-modal");
        const contentSpan = document.getElementById("view-once-modal-content");
        const closeBtn = document.getElementById("view-once-modal-close-btn");
        
        contentSpan.innerText = plaintext;
        modal.classList.add("active");
        
        msg.opened = true;
        msg.content = "[Opened view-once message]";
        delete msg.encrypted_payload;
        
        persistChats();
        renderMessages();
        
        const handleClose = () => {
            modal.classList.remove("active");
            contentSpan.innerText = "";
            closeBtn.removeEventListener("click", handleClose);
        };
        
        closeBtn.addEventListener("click", handleClose);
        
    } catch (err) {
        alert("Failed to decrypt message: " + err);
    }
}

// Download, Decrypt, and save/render E2EE file
export async function downloadAndDecryptFile(partner, msgIndex) {
    const chatObj = state.chats[partner];
    if (!chatObj) return;
    const m = chatObj.messages[msgIndex];
    if (!m || m.opened) return;

    const fileStatus = document.getElementById(`file-status-${msgIndex}`);
    const fileAction = document.getElementById(`file-action-${msgIndex}`);

    if (fileStatus) fileStatus.innerText = "Downloading...";
    if (fileAction) fileAction.innerHTML = `<div class="spinner" style="width: 14px; height: 14px; border-width: 1.5px;"></div>`;

    try {
        const path = `/api/download_file/${m.file_uuid}`;
        const headers = await makeAuthHeadersJS(state.username, state.privateKeyPem, "GET", path);
        const res = await fetch(`${API_URL}${path}`, { headers });
        
        if (res.status !== 200) {
            const errText = await res.text();
            throw new Error(errText || "Download failed.");
        }

        const data = await res.json();
        
        if (fileStatus) fileStatus.innerText = "Decrypting...";
        const decryptedBuffer = await decryptBytesJS(data.encrypted_data, state.privateKeyPem);
        
        if (m.view_once) {
            m.opened = true;
            m.content = "[Opened view-once file]";
            
            if (m.file_type === "image") {
                const b64 = arrayBufferToBase64(decryptedBuffer);
                const dataUrl = `data:${imageMime(m.original_name)};base64,${b64}`;
                
                const modal = document.getElementById("view-once-modal");
                const contentSpan = document.getElementById("view-once-modal-content");
                const closeBtn = document.getElementById("view-once-modal-close-btn");
                
                contentSpan.innerHTML = `
                    <div style="display: flex; flex-direction: column; gap: 8px; align-items: center;">
                        <span style="font-weight: 500; font-size: 13px; color: var(--text-muted);">${escapeHtml(m.original_name)}</span>
                        <img src="${escapeHtml(dataUrl)}" style="max-width: 100%; max-height: 350px; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.5);" />
                    </div>
                `;
                modal.classList.add("active");
                
                const handleClose = () => {
                    modal.classList.remove("active");
                    contentSpan.innerHTML = "";
                    closeBtn.removeEventListener("click", handleClose);
                    
                    chatObj.messages.splice(msgIndex, 1);
                    persistChats();
                    renderMessages();
                };
                closeBtn.addEventListener("click", handleClose);
            } else {
                const blob = new Blob([decryptedBuffer], { type: "application/octet-stream" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = m.original_name;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                
                const modal = document.getElementById("view-once-modal");
                const contentSpan = document.getElementById("view-once-modal-content");
                const closeBtn = document.getElementById("view-once-modal-close-btn");
                
                contentSpan.innerHTML = `
                    <div style="text-align: center; color: var(--text-color);">
                        <span style="font-size: 24px; display: block; margin-bottom: 8px;">📥</span>
                        <span style="font-weight: 600; font-size: 14px; display: block; margin-bottom: 4px;">File Downloaded</span>
                        <span style="font-size: 12px; color: var(--text-muted);">${escapeHtml(m.original_name)}</span>
                    </div>
                `;
                modal.classList.add("active");
                
                const handleClose = () => {
                    modal.classList.remove("active");
                    contentSpan.innerHTML = "";
                    closeBtn.removeEventListener("click", handleClose);
                    
                    chatObj.messages.splice(msgIndex, 1);
                    persistChats();
                    renderMessages();
                };
                closeBtn.addEventListener("click", handleClose);
            }
        } else {
            if (m.file_type === "image") {
                const b64 = arrayBufferToBase64(decryptedBuffer);
                const dataUrl = `data:${imageMime(m.original_name)};base64,${b64}`;
                
                m.decrypted_data_url = dataUrl;
                m.status_label = "Decrypted";
            } else {
                const blob = new Blob([decryptedBuffer], { type: "application/octet-stream" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = m.original_name;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                
                m.status_label = "Downloaded";
            }
            m.opened = true;
            persistChats();
            renderMessages();
        }
    } catch (err) {
        console.error(err);
        if (fileStatus) fileStatus.innerText = "Error: " + err.message;
        if (fileAction) {
            if (m.view_once) {
                fileAction.innerHTML = `
                    <button class="action-icon-btn" data-action="download" data-partner="${escapeHtml(partner)}" data-idx="${msgIndex}" style="color: var(--danger);" title="Retry">
                        👁️
                    </button>`;
            } else {
                fileAction.innerHTML = `
                    <button class="action-icon-btn" data-action="download" data-partner="${escapeHtml(partner)}" data-idx="${msgIndex}" style="color: var(--accent-hover);" title="Retry">
                        📥
                    </button>`;
            }
        }
    }
}

// Send message (Handles staged file upload + text sending)
export async function sendMessage() {
    const text = messageInput.value.trim();
    const staged = state.staged_file;
    if (!text && !staged) return;
    if (!state.recipient) {
        alert("Please select a chat first!");
        return;
    }
    
    messageInput.value = "";
    const isViewOnce = state.viewOnceNext;
    
    // Turn off view-once indicator if active
    if (isViewOnce) {
        state.viewOnceNext = false;
        viewOnceBtn.classList.remove("view-once-active");
        viewOnceBtn.style.color = "";
        const viewOnceBadge = document.getElementById("view-once-active-dot");
        if (viewOnceBadge) viewOnceBadge.classList.add("hidden");
    }

    // If a file is staged, upload & send it
    if (staged) {
        state.staged_file = null;
        stagedFileContainer.classList.add("hidden");
        fileInput.value = "";
        
        uploadProgressContainer.classList.remove("hidden");
        uploadStatusText.innerText = "Reading file...";
        uploadProgressBar.style.width = "10%";
        uploadPercentageText.innerText = "10%";

        const fileReader = new FileReader();
        fileReader.onload = async function() {
            try {
                const arrayBuffer = fileReader.result;
                
                uploadStatusText.innerText = "Encrypting file (E2EE)...";
                uploadProgressBar.style.width = "30%";
                uploadPercentageText.innerText = "30%";
                
                const encryptedB64 = await encryptBytesJS(arrayBuffer, state.recipientPubKey);
                
                uploadStatusText.innerText = "Uploading to server...";
                uploadProgressBar.style.width = "60%";
                uploadPercentageText.innerText = "60%";
                
                const path = "/api/upload_file";
                const fileType = guessFileType(staged.name);
                
                const uploadPayload = {
                    sender: state.username,
                    recipient: state.recipient,
                    encrypted_data: encryptedB64,
                    original_name: staged.name,
                    file_type: fileType
                };
                
                const bodyText = JSON.stringify(uploadPayload);
                const headers = await makeAuthHeadersJS(state.username, state.privateKeyPem, "POST", path, bodyText);
                headers["Content-Type"] = "application/json";
                
                const resp = await fetch(`${API_URL}${path}`, {
                    method: "POST",
                    headers: headers,
                    body: bodyText
                });
                
                if (resp.status !== 200) {
                    const errText = await resp.text();
                    throw new Error("Upload failed: " + errText);
                }
                
                const uploadData = await resp.json();
                const fileUuid = uploadData.uuid;
                
                uploadProgressBar.style.width = "90%";
                uploadPercentageText.innerText = "90%";
                
                const timestamp = new Date().toISOString();
                
                const msgObj = {
                    sender: state.username,
                    is_file: true,
                    file_uuid: fileUuid,
                    original_name: staged.name,
                    file_type: fileType,
                    view_once: isViewOnce,
                    timestamp: timestamp,
                    read: true
                };
                
                await saveChatToLocalStorage(state.recipient, msgObj);
                renderMessages();
                renderInbox();
                
                const signature = await signFileMessageJS(
                    state.privateKeyPem, state.username, state.recipient,
                    fileUuid, staged.name, fileType, isViewOnce
                );
                const fileMsgPayload = {
                    type: "file_message",
                    sender: state.username,
                    recipient: state.recipient,
                    file_uuid: fileUuid,
                    original_name: staged.name,
                    file_type: fileType,
                    view_once: isViewOnce,
                    signature: signature,
                    timestamp: timestamp
                };
                
                if (state.ws && state.ws.readyState === WebSocket.OPEN) {
                    state.ws.send(JSON.stringify(fileMsgPayload));
                } else {
                    const fallbackPath = "/api/send_ws_fallback";
                    const fallbackBody = JSON.stringify({ payload: JSON.stringify(fileMsgPayload) });
                    const fallbackHeaders = await makeAuthHeadersJS(state.username, state.privateKeyPem, "POST", fallbackPath, fallbackBody);
                    fallbackHeaders["Content-Type"] = "application/json";
                    await fetch(`${API_URL}${fallbackPath}`, {
                        method: "POST",
                        headers: fallbackHeaders,
                        body: fallbackBody
                    });
                }
                
                uploadProgressBar.style.width = "100%";
                uploadPercentageText.innerText = "100%";
                uploadStatusText.innerText = "Completed!";
                setTimeout(() => {
                    uploadProgressContainer.classList.add("hidden");
                    uploadProgressBar.style.width = "0%";
                }, 1000);
                
            } catch (err) {
                alert("Failed to send file: " + err.message);
                uploadProgressContainer.classList.add("hidden");
            }
        };
        fileReader.onerror = function() {
            alert("File read error.");
            uploadProgressContainer.classList.add("hidden");
        };
        fileReader.readAsArrayBuffer(staged);
    }

    // If there is text message, send it
    if (text) {
        try {
            let encryptedPayload, textMsgPayload;
            const timestamp = new Date().toISOString();
            
            if (state.isGroup) {
                const groupKeyHex = await dbGet("group_keys", state.recipient);
                if (!groupKeyHex) {
                    alert("Encryption key for this group was not found in local storage!");
                    return;
                }
                encryptedPayload = await encryptSymmetricJS(text, groupKeyHex);
                
                // Sign the message
                const dataToSign = new TextEncoder().encode(state.username + ":" + state.recipient + ":" + encryptedPayload);
                const signature = await signDataJS(state.privateKeyPem, dataToSign);
                
                textMsgPayload = {
                    "type": "group_message",
                    "sender": state.username,
                    "group_id": state.recipient,
                    "encrypted_payload": encryptedPayload,
                    "signature": signature,
                    "timestamp": timestamp
                };
            } else {
                encryptedPayload = await encryptMessageJS(text, state.recipientPubKey);
                textMsgPayload = {
                    "type": "message",
                    "sender": state.username,
                    "recipient": state.recipient,
                    "encrypted_payload": encryptedPayload,
                    "view_once": isViewOnce,
                    "signature": await signDirectMessageJS(state.privateKeyPem, state.username,
                                                           state.recipient, encryptedPayload),
                    "timestamp": timestamp
                };
                // Kalıcı birebir mesajlara düzenleme/silme için kararlı kimlik
                if (!isViewOnce) {
                    const msgUid = crypto.randomUUID().replace(/-/g, "");
                    textMsgPayload.msg_uid = msgUid;
                    textMsgPayload.uid_sig = await signDataJS(state.privateKeyPem,
                        uidSigData(state.username, state.recipient, msgUid, encryptedPayload));
                }
            }
            
            const msgObj = {
                sender: state.username,
                content: text,
                timestamp: timestamp,
                view_once: isViewOnce,
                read: true
            };
            if (textMsgPayload.msg_uid) msgObj.msg_uid = textMsgPayload.msg_uid;
            
            await saveChatToLocalStorage(state.recipient, msgObj);
            renderMessages();
            renderInbox();
            
            await sendFrameWithFallback(textMsgPayload);
        } catch (err) {
            console.error("Failed to send message:", err);
            alert("Failed to send message: " + err);
        }
    }
}

// ── Düzenle / herkesten sil penceresi ──
const editModal = document.getElementById("edit-message-modal");
const editInput = document.getElementById("edit-message-input");
let editTarget = null;   // { partner, msgUid, oldText }

export function openMessageActions(msgIndex) {
    const partner = state.recipient;
    const m = state.chats[partner] && state.chats[partner].messages[msgIndex];
    if (!m || !m.msg_uid || m.sender !== state.username || m.deleted) return;
    editTarget = { partner, msgUid: m.msg_uid, oldText: m.content };
    editInput.value = m.content;
    editModal.classList.add("active");
    editInput.focus();
}

function closeMessageActions() {
    editModal.classList.remove("active");
    editTarget = null;
}

async function commitMessageChange(kind) {
    if (!editTarget) return;
    const { partner, msgUid, oldText } = editTarget;
    const newText = editInput.value.trim();
    if (kind === "message_edit" && (!newText || newText === oldText)) {
        closeMessageActions();
        return;
    }
    closeMessageActions();
    // Önce yerelde uygula (anında görünür), sonra karşı tarafa imzalı gönder
    if (!applyMessageChange(partner, msgUid, state.username, kind, newText)) return;
    await persistChats();
    renderMessages();
    renderInbox();
    try {
        await sendMessageChange(kind, partner, msgUid, newText);
    } catch (err) {
        console.error("Failed to send modification:", err);
        appendSystemMessage(partner, "⚠️ Failed to send modification to peer.");
    }
}

if (editModal) {
    document.getElementById("edit-message-cancel-btn").addEventListener("click", closeMessageActions);
    document.getElementById("edit-message-save-btn").addEventListener("click", () => commitMessageChange("message_edit"));
    document.getElementById("edit-message-delete-btn").addEventListener("click", () => commitMessageChange("message_delete"));
    editInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); commitMessageChange("message_edit"); }
        if (e.key === "Escape") closeMessageActions();
    });
}

// Mesaj balonlarındaki düğmeler: satır içi onclick yerine olay devri (CSP'de
// 'unsafe-inline' yok). Veriler data-* özniteliklerinden okunur, kod olarak çalışmaz.
document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-action]");
    if (!el) return;
    const idx = Number.parseInt(el.dataset.idx, 10);
    if (!Number.isInteger(idx)) return;
    switch (el.dataset.action) {
        case "download":
            downloadAndDecryptFile(el.dataset.partner || "", idx);
            break;
        case "view-once":
            openViewOnceMessage(el, el.dataset.partner || "", idx);
            break;
        case "msg-actions":
            openMessageActions(idx);
            break;
    }
});

// Listeners to custom events from ws.js or db.js
window.addEventListener('chats-updated', () => renderInbox());
window.addEventListener('messages-updated', () => renderMessages());
window.addEventListener('presence-updated', (e) => setPresenceUI(e.detail.partner, e.detail.online));
window.addEventListener('typing-updated', (e) => showTyping(e.detail.partner, e.detail.isTyping));
window.addEventListener('avatars-updated', () => { renderInbox(); renderChatHeaderAvatar(); });
window.addEventListener('system-message', (e) => appendSystemMessage(e.detail.partner, e.detail.text));
window.addEventListener('ephemeral-status-synced', (e) => {
    if (state.recipient === e.detail.partner) {
        state.ephemeral = e.detail.ephemeral;
        if (ephemeralBtn) {
            ephemeralBtn.classList.toggle("ephemeral-active", state.ephemeral);
            ephemeralBtn.title = state.ephemeral ? "Ephemeral Mode ON (chat history not saved)" : "Ephemeral Mode (Don't save chat history)";
        }
    }
});
