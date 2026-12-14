# 🔐 HybridP2P Messenger: Zero-Knowledge E2EE Messenger

[![tests](https://github.com/erkinavcii/HybridP2P-Messenger/actions/workflows/tests.yml/badge.svg)](https://github.com/erkinavcii/HybridP2P-Messenger/actions/workflows/tests.yml)
[![Windows Release](https://img.shields.io/github/v/release/erkinavcii/HybridP2P-Messenger?label=Windows%20Release)](https://github.com/erkinavcii/HybridP2P-Messenger/releases/latest)

A secure, private, and lightweight hybrid peer-to-peer messaging application designed to withstand network-level surveillance and server compromises. Built with **FastAPI** (Server) and **Flet** (Client, Python-based Flutter), it employs state-of-the-art cryptography (RSA-4096 and AES-256-GCM) to implement true **End-to-End Encryption (E2EE)** for text messages, E2EE read receipts (double green ticks), ephemeral/view-once chats, files, multi-user groups, and voice/video calling.

---

## 🖼️ Screenshots

| E2EE Web Messenger | Serverless "Walkie-Talkie" P2P Mode |
|---|---|
| ![HybridP2P E2EE Web Chat](docs/images/web-chat.png)<br>*Browser-side RSA-4096 + AES-256-GCM encrypted messaging, signed 1:1 chats, inbox sidebar, online presence, and E2EE read receipts (double green ticks).* | ![HybridP2P Serverless P2P Mode](docs/images/serverless-p2p.png)<br>*Zero-server direct WebRTC connection setup with ephemeral identity fingerprint, STUN/LAN selector, signed one-time offer code, and QR exchange.* |

---

## ✨ Key Features

* **End-to-End Encrypted (E2EE) Messaging:** Full confidentiality and integrity using RSA-4096 and AES-256-GCM.
* **E2EE File & Image Sharing:** Files are encrypted locally on the sender's device before upload, stored as zero-knowledge blobs on the server, and permanently deleted immediately upon download. Supports inline image rendering.
* **E2EE Read Receipts (Double Green Ticks):** Fully encrypted status tracking notifying senders when their messages have been read by the recipient.
* **Ephemeral Chat Mode:** Sync-capable ephemeral messaging that keeps conversations strictly in volatile memory (RAM) and never writes them to disk.
* **View-Once Messages & Files:** Individual text messages or files that can be opened only once before being permanently deleted from RAM and UI.
* **E2EE VoIP Voice & Video Calling (STUN-First P2P):**
  * **Direct P2P First (STUN):** Uses STUN to negotiate direct peer-to-peer connections, so media normally does not pass through any server. Public STUN by default, or your own coturn (see DEPLOY.md).
  * **End-to-End Cryptography:** Media stream is fully E2EE using DTLS-SRTP, ensuring neither the ISP nor the server can intercept audio/video.
  * **TURN Fallback (Optional):** When a direct path is impossible (CGNAT, symmetric NAT), calls can be relayed through a TURN server such as the bundled coturn profile; the stream stays encrypted.
  * **Audio Processing:** The web client enables WebRTC echo cancellation, noise suppression and automatic gain control. *(Adaptive resolution/frame rate on weak connections is planned, not yet implemented.)*
* **Zero-Knowledge Multi-User Groups:** Employs a Shared Group Symmetric Key architecture with cryptographic rekeying upon member additions/removals (a removed member cannot read new messages), keeping upload bandwidth constant at $O(1)$. *(Per-message forward secrecy à la Signal's Double Ratchet is not implemented.)*
* **Serverless "Walkie-Talkie" Mode:** When both people are online, they can connect directly device-to-device with no server at all by exchanging one-time connection codes (copy-paste or QR). Codes are signed with the sender's identity key and bound to the WebRTC/DTLS session, so a tampered or impersonated code is detected against your contact list. Text chat and file transfer (accept/reject, SHA-256 verified, up to 1 GB) work today, and the mode starts without contacting any server: use **"Sunucusuz başlat"** on the login screen or run `python serverless_client.py`. On phones (or any browser) use **`serverless.html`**: a single self-contained file that can be opened from the relay (`/serverless.html`), any static host, or shared as a file; it talks to the desktop with the same signed codes: chat, file transfer and voice/video calls (front/back camera, mute, camera off), and its CSP forbids every network request except WebRTC. You choose who helps the two devices find each other ("Bağlantı yardımcısı"): Google + Cloudflare STUN (default), only one of them, your own STUN/TURN server, or LAN-only with no outside request at all. An **Android app** (`android/`, package `com.erkin.hybridp2p`) wraps the same page so it runs without a browser or any network fetch: it adds saving received files to Downloads, the share sheet, clipboard, QR scanning (ZXing, no Google services) and keeping the screen on during calls.
* **Secure Passwordless Authentication:** Connections and modifying API requests are authenticated using cryptographic challenges and RSA-PSS signatures.
* **Step-by-step Connection Flow:** The serverless connection wizard (desktop) and `serverless.html` guide you one step at a time: create the code, send it, wait for the reply, paste it and connect. The current step is highlighted and finished steps collapse. A slow connection shows a hint with things to try.
* **Animated Chain Loader:** Startup, key generation and waiting states show a brand animation of two interlocking rings (desktop `ChainLoader` / `BusyOverlay`; SVG + CSS in the page and the web client, which respects `prefers-reduced-motion`). The desktop window shows the first frame quickly because `client.py` is a thin entry point that loads the heavy modules in the background.
* **Contact Verification & Strict Mode:** Compare a safety number to confirm a serverless contact; optionally block files and video for unverified contacts (see section 6 of the authentication chapter).

---

## 🛡️ Threat Model & Security Guarantees

The core design philosophy of HybridP2P Messenger is **Zero-Knowledge and Hostile Server Immunity**. We assume the server hosting the relay is actively compromised, monitored by third parties, or run by an untrusted entity ("Big Brother").

### 1. Server Compromise Immunity
* **No Private Keys on Server:** Private keys (`private_key.pem`) are generated locally on the client's device and **never** transmitted to or stored on the server. The server only stores public keys (`public_key.pem`) used for initial handshake routing.
* **Zero Plaintext Logs:** The server acts as a blind relay. Every message payload (text, metadata, file) is encrypted before transit. The server only sees base64-encoded blobs, random nonces, and destination routing tags.
* **Instant Deletion (Zero-Knowledge Storage):** Once a message is delivered to the recipient over WebSockets, it is permanently deleted from the server database. Offline messages are stored encrypted and deleted immediately upon retrieval.
* **Physical Isolation:** If the server is seized or compromised, the attacker cannot read any past or future messages. The cryptographic secrets are isolated entirely on the physical devices of the end-users.

### 2. Resistance to Passive Wiretapping
All communications (WebSockets and REST API) are encrypted end-to-end. Even without TLS/HTTPS at the transport layer, an attacker sniffing the network packets cannot decrypt the payloads because the cryptographic handshake happens strictly peer-to-peer at the application layer.

### 3. Web Client Security Discrepancy & Self-Hosting
* **Web Client Security Caveat:** Unlike the native desktop client (`client.py`) which runs code locally, the web client (`static/index.html`) is served directly by the relay server. If the server is compromised, an attacker could inject malicious JavaScript to intercept private keys or plaintexts. Thus, the Web client is for convenience, while the desktop client should be used for maximum security.
* **Self-Hosting as a Private Node:** Anyone can run `server.py` on their private computer to instantly designate it as a private central messaging node and server. This keeps all metadata and encrypted database storage under your direct physical custody.

---

## 🔑 Cryptographic Architecture

We combine asymmetric and symmetric cryptography (hybrid encryption) to achieve optimal performance and security:

```
[ Sender Client ]                                                [ Recipient Client ]
  │                                                                ▲
  ├── 1. Generate random AES-256-GCM Session Key                    │
  ├── 2. Encrypt Plaintext using AES Session Key                    │
  ├── 3. Encrypt AES Key using Recipient's RSA-4096 Public Key      │
  │                                                                │
  ├── 4. Send Payload: [RSA-Encrypted AES Key] + [AES-Ciphertext]  │
  │                                                                │
  ▼                                                                │
[ UNTRUSTED RELAY SERVER ] ───► (Relays encrypted payload) ───────┘
                                                                   │
                                                                   └── 5. Decrypt AES Key using Private RSA-4096 Key
                                                                   └── 6. Decrypt Ciphertext using AES Key
```

* **RSA-4096 (OAEP with SHA-256 MGF1):** Used for asymmetric key exchange and wrapping symmetric session keys. The 4096-bit key length gives a large security margin against classical attacks.
* **RSA-PSS Signatures:** Used for challenge-response connection handshakes and API request verification. We employ **PSS (Probabilistic Signature Scheme)** padding with **SHA-256** hashing to guarantee secure, randomized signatures.
* **AES-256-GCM:** Used for symmetric encryption of message payloads and files. GCM (Galois/Counter Mode) provides **Authenticated Encryption with Associated Data (AEAD)**, ensuring confidentiality, integrity, and authenticity.

---

## 🔒 Authentication & MITM Defenses

To ensure absolute client authenticity without passwords, the messenger employs cryptographic signature-based handshakes, request-bound REST headers, and out-of-band contact sharing.

### 1. WebSocket Challenge-Response Handshake
Whenever a client connects to the WebSocket endpoint (`ws://127.0.0.1:8000/ws/{username}`):
1. The server generates a random UUIDv4 challenge nonce.
2. The client signs this challenge nonce locally using their RSA Private Key.
3. The client sends the Base64 signature back to the server.
4. The server fetches the registered public key of that username and verifies the signature. If valid, the connection is accepted; otherwise, it is disconnected immediately.

Clients check the format before signing: both the desktop and the web client sign only a lowercase UUIDv4 challenge. Anything else makes them close the socket, warn the user and retry after 5 minutes, so a hostile server cannot get a signature over text of its choosing (for example a forged `sender:recipient:payload` message). The server's challenge format must therefore stay `uuid4`.

### 2. Request-Bound API Signatures
All state-modifying or sensitive REST API calls require signature headers to prevent replay attacks and API abuse:
* **X-Username**: Requester's username.
* **X-Timestamp**: Current ISO UTC timestamp (prevents replay attacks with a 5-minute drift check).
* **X-Signature**: A base64 RSA-PSS signature of the request metadata:
  ```
  METHOD
  PATH
  TIMESTAMP
  BODY_SHA256
  ```
  The server hashes the incoming request body, concatenates it with the method, path, and timestamp, and verifies the signature against the database public key.

### Username Format
Usernames must match `^[a-z0-9_]{2,32}$` (lowercase letters, digits, underscore; 2–32 chars). The rule is enforced by the server at `/api/register` and repeated in both clients for immediate feedback. The desktop check is mandatory on its own, not just cosmetic: the username becomes the local key directory name (`~/.hybridp2p_messenger/{username}/`) *before* the server is contacted, so an unchecked name could write key material under an arbitrary path or leak pasted secrets into a folder name.

### 3. Server-Side Sender & Group Broadcast Enforcement
* **Anti-Spoofing**: The server completely overrides the `sender` field in all incoming WebSocket packet payloads to the authenticated connection username.
* **Group Broadcast Membership Checks**: The server verifies that the sending username is a registered member of the target group before BroadCasting or queueing any group message.

### 4. Message Authenticity — Signed Direct Messages (RSA-PSS)

E2EE guarantees **confidentiality** (nobody can read the message) but not **authenticity** (that the message really came from who it claims). Without signatures, a compromised relay server could inject a fabricated message that appears to come from one of your contacts — it could not read your conversation, but it could put words in someone's mouth.

Direct (1:1) messages are therefore signed with the sender's RSA private key, using the same RSA-PSS scheme already applied to group messages:

* **Signed data**: `{sender}:{recipient}:{encrypted_payload}` — the recipient is included so a hostile server cannot re-target the same signed message at a different user.
* **Verification**: the receiving client resolves the sender's public key (from the local contacts store, or fetching and pinning it on first use) and verifies before decrypting. A message carrying an **invalid** signature is discarded and a warning is written into the chat history.
* **Downgrade protection (trust-on-first-signature)**: the first time a valid signature is seen from a contact, that contact is flagged as signing (`contacts.signs_messages`). From then on, an **unsigned** message from that contact is rejected as well. Without this, an attacker could simply strip the signature to bypass verification.
* **Backwards compatibility**: both the desktop and the web client sign and verify direct messages. Contacts that have never sent a signature (older builds) are still accepted unsigned, so existing conversations keep working; this fallback can be removed to make verification mandatory.
* Verification is applied on **both** delivery paths — live WebSocket and the offline/REST queue — so an attacker cannot bypass it by sending while the recipient is offline.

### Editing and Deleting Messages
You can edit your own direct messages or delete them for everyone (⋮ icon, right-click or long-press on your bubble). Every new direct message gets a client-generated `msg_uid`, bound to the message by a separate signature `uid_sig` over `uid:{sender}:{recipient}:{msg_uid}:{payload}`. Without that binding a compromised server could swap the ids of two messages and redirect your "delete A" to message B; with it, a swapped id fails verification and the message is simply shown as not editable. `message_edit` (new text encrypted to the recipient) and `message_delete` are signed with domain-separated data (`edit:…` / `delete:…`), so neither can be replayed as the other, and they only ever touch messages whose stored sender is the signer. Deleted messages keep an empty "This message was deleted" placeholder; the content itself is wiped from the local database. Existing signature formats are unchanged, so older clients keep working (they just ignore the new fields).

### End-to-End Encrypted Profile Photos
Profile photos never reach the server in readable form. When you pick a photo it is cropped to a 128×128 JPEG locally, then sent to each contact separately, encrypted with **that contact's** public key and signed with yours (`avatar_update` frame). The signed data is domain-separated (`avatar:{sender}:{recipient}:{payload}`) so an avatar signature can never be replayed as a message signature, and unsigned or wrongly signed avatars are rejected outright. Received images are decoded and **re-encoded** before being stored, which drops metadata (e.g. EXIF location) and anything embedded in the file; oversized inputs and decompression bombs are refused. The server keeps at most one pending avatar per sender/recipient pair in its offline queue.

### Link Previews (Sender-Generated, Encrypted)
When a direct message contains a link, the **sender's** client fetches the page title, description and image, shrinks the image to a small JPEG, and sends that preview **encrypted to the recipient** in an optional `encrypted_preview` field next to the message. The recipient never connects to the website, so the site learns nothing about them, and the server never sees the URL. The preview is signed together with the message it belongs to (`preview:{sender}:{recipient}:{payload}:{encrypted_preview}`), so a server cannot move a preview onto a different message; unsigned or forged previews are dropped while the message itself is still shown. Received previews are validated (http/https links only, length limits) and the image is re-encoded. On the sending side, fetching refuses private, loopback and link-local addresses on every redirect hop, so a malicious link cannot make your client probe your local network; it also enforces time and size limits. A failed fetch never blocks sending. The trade-off is that the website sees the **sender's** IP, so the feature can be turned off in Settings ("Link önizleme"). View-once and group messages never carry previews, and older clients simply ignore the extra field.

### 5. Out-of-Band Contact Cards & MITM Detection
Users can share their **Contact Cards** (containing username, public key PEM, and a SHA-256 fingerprint) out-of-band:
* **Contact Cards**: Clicking the **Kimliği Kopyala (Contact Card)** button copies a structured JSON contact card. Pasting this JSON directly into the recipient field imports and saves the contact locally.
* **First-Time Connection Alert (TOFU)**: If a user connects to a recipient for the first time without their contact card, the client fetches the public key from the server and prompts the user with a dialog to verify the key fingerprint.
* **MITM warning popup**: If a recipient's public key changes on the server, the client detects the difference against the local contacts store, blocks connection, and warns the user with a dialog.

---

### 6. Contact Verification (Safety Number) & Strict Mode — Serverless Mode
The signed one-time codes are the only thing that carries a peer's public key in serverless mode, so a man in the middle on the channel you used to send the code (chat app, e-mail, a public QR) could in principle swap it at first contact. To rule that out, both sides can compare a **safety number**:

* **Safety number:** 20 digits shown as 4 groups of 5 (`hybridp2p-sn:v1`): SHA-256 over each person's username and public key, two groups per person, ordered by username so both sides see the same number. It is computed locally; nothing is sent and the connection protocol is unchanged. Read it aloud on a voice call or compare it in person. It is available in the desktop contact dialog and on the call screen, and in `serverless.html`.
* **Verified state:** when the numbers match, mark the contact as verified. The mark is stored per device and is reset automatically if the contact's key ever changes.
* **Strict mode (optional, off by default):** with strict mode on and an unverified peer, file sending is blocked, incoming file offers are rejected automatically and video calls are refused. Text chat and voice calls stay allowed, because the number is compared by voice. Desktop: setting `p2p_strict`; the page has the same switch.
* Verification is voluntary and per device. It is not available for server-mode contacts yet, and there is no QR-based verification yet (see `KNOWN_ISSUES.md` section 14).

## 👥 Group Chat Architecture & Rekeying Protocol

In E2EE, group messaging presents a major cryptographic scaling challenge. We implement a **Shared Group Symmetric Key** (a custom variant of Signal's Sender Keys approach) to balance client-side performance, network bandwidth, and strict security properties.

### Why not Naïve N-RSA (Multi-Encryption)?
In a naïve E2EE group chat implementation:
1. To send a single group message to $N$ members, the sender must encrypt the message's AES key $N-1$ times using each member's individual RSA Public Key.
2. The client must upload $N-1$ different payloads, or a single massive payload containing all $N-1$ wrapped keys.
3. This scales linearly $O(N)$ in terms of client CPU cycles and upload bandwidth. In a group of 10 members, a client wastes battery and bandwidth encrypting and sending the same message 9 times.

### Our Solution: Shared Group Symmetric Key
Instead of multi-encrypting every message, we decouple key distribution from message transmission.

1. **Group Creation & Key Setup:**
   * When a group is created, the creator client generates a cryptographically secure, random 256-bit AES key: the `Group Symmetric Key`.
   * The creator registers the group on the server (`POST /api/groups`) with its member list.
   * The creator distributes this `Group Symmetric Key` to the other $N-1$ members by encrypting it individually with their RSA Public Keys and sending a special `group_key_dist` system message.
   * Every member decrypts the key and stores it in their local SQLite database (`group_keys` table).
   * The distribution frame is signed over `gkd:v1:{sender}:{recipient}:{group_id}:{encrypted_payload}`, and the server relays it only if both sender and recipient are members of the group. Receivers always reject an invalid signature; the first key for a group is accepted even unsigned (older clients), but replacing an existing key requires a valid signature. An accepted replacement is announced with a system message in the chat; a rejected one leaves the old key in place and shows a warning.
2. **Normal Message Flow:**
   * When a member sends a message to the group, they encrypt the text **once** with the `Group Symmetric Key` using AES-256-GCM.
   * The client sends a single ciphertext packet to the server via WebSockets.
   * The server queries the group member list and replicates (fans out) the same ciphertext to all online/offline members.
   * Each recipient retrieves the `Group Symmetric Key` from their local database and decrypts the message.
   * **Result:** Client upload bandwidth is $O(1)$ (minimal load). The server handles replication, which is computationally trivial since the server does not decrypt anything.

### Cryptographic Key Rotation (Rekeying)
To maintain security boundaries during membership changes, we enforce strict key rotation rules:

#### A. Member Join (Minimal Overhead)
* When a new member is added to the group, the client performing the addition registers the user on the server.
* The adding client fetches the current `Group Symmetric Key` from their local store, encrypts it using the new member's RSA Public Key, and sends it to them.
* *Security Trade-off:* This assumes trust in the new member regarding future messages. Since the server deletes delivered messages immediately (Zero-Knowledge), the new member cannot fetch and decrypt past historical messages even if they hold the current key, preserving practical privacy.

#### B. Member Leave / Removal (Strict Forward Secrecy)
* If a member leaves or is removed, we must ensure they can **never** decrypt future group messages.
* **Rekeying Protocol:**
  1. The client performing the removal (or the group creator) generates a brand new `Group Symmetric Key`.
  2. The client updates their own local database with this new key.
  3. The client calls the server API to remove the member from the group database.
  4. The client encrypts the **new** `Group Symmetric Key` individually for all **remaining** group members (using their respective RSA Public Keys) and distributes it via `group_key_dist`.
  5. The removed member is excluded from this distribution. All remaining members update their local store with the new key.
  6. Subsequent group messages are encrypted with the new key. The removed member has no access to the new key and cannot read any new traffic.

#### C. Group Impersonation Defense (RSA Signature Verification)
* To prevent a compromised server or any unauthorized user from broadcasting fake messages under a group member's name, every group message payload is signed with the sender's individual RSA Private Key.
* Specifically, the client signs a payload containing `{sender_username}:{group_id}:{encrypted_symmetric_payload}`.
* Receiving clients fetch the sender's public key (either from their local contacts store or dynamically from the server) and verify the RSA-PSS signature before decrypting the message. If the signature is invalid, the message is flagged as a potential impersonation attempt and rejected.

---

## 🔄 Ephemeral & View-Once Mechanics

### Ephemeral Mode (Temporary Chat)
* When either user toggles Ephemeral Mode, a sync signal is sent via WebSockets (or queued offline).
* Once active, incoming and outgoing messages are stored only in volatile memory (RAM) on the client side and are never committed to the local SQLite database (`messages.db`).
* When the chat window is closed or the app is terminated, these messages vanish forever.

### View-Once Messages
* Users can flag individual messages (text or files) as "View-Once" by toggling the eye icon (`👁️`).
* Regardless of the chat's local database settings, view-once messages are **never** stored on disk.
* Upon clicking the view-once chat bubble, a pop-up dialog opens. Once the dialog is closed (by clicking the close icon, clicking the close button, or clicking outside), the message plaintext is immediately wiped from memory and the chat bubble is permanently removed from the UI.

### E2EE File & Image Sharing
* **Client-Side Symmetric Encryption:** Files and images are encrypted locally on the sender's device using AES-256-GCM before upload.
* **Zero-Knowledge Server Storage:** The encrypted file blob is uploaded to the server's database (`file_store` table) and associated with a unique UUID. The server has no knowledge of the decryption keys or the original contents.
* **Automatic Deletion on Delivery:** Once the recipient successfully downloads the file, the server immediately and permanently deletes the encrypted blob from its disk (`Zero-Knowledge` delivery).
* **Inline Image Thumbnails:** If the file type is detected as an image, it renders as an inline thumbnail within the chat view upon decryption. Other files can be downloaded directly to the client's local `Downloads/HybridP2P` directory (the desktop client sanitizes the received file name and never overwrites an existing file).
* **View-Once File Protection:** If a file/image is marked as view-once, the decrypted content is displayed inside a pop-up dialog (or saved to disk for non-images). Once closed, the dialog is dismissed and the bubble is permanently removed from the chat history.

---

## ☑️ E2EE Read Receipts (Seen Status)

To prevent the server from gathering metadata about when a message was read, read receipts are fully encrypted and signed at the application layer:
* **Status States:**
  * **Single Gray Tick (Sent):** The message has been encrypted and uploaded to the server, and is either waiting in the recipient's offline queue or the recipient is connected but has not opened the specific chat.
  * **Double Green Ticks (Read/Seen):** The recipient has opened the chat window, decrypted the message, and transmitted a signed `read_receipt` back to the sender.
* **Cryptographic Delivery:**
  * When a user opens a chat, the client sends a `read_receipt` message type via WebSockets containing `{recipient, sender, timestamp}`.
  * Like regular messages, if the sender is offline when the receipt is sent, the server queues it and delivers it as soon as the sender connects, updating the local database state and UI in real-time.

---

## 📞 E2EE VoIP Voice & Video Calling (STUN-First P2P)

HybridP2P Messenger provides end-to-end encrypted voice and video calls (standard WebRTC, DTLS-SRTP). Media flows directly between devices whenever possible; the server only relays call setup messages.

### 1. Peer-to-Peer STUN-First Architecture
To bypass firewall constraints and establish direct device-to-device streaming without expensive relay server costs:
* **STUN Signaling:** The clients get the ICE server list from `GET /api/ice_servers` (signed request) to discover their external public IP addresses and ports. By default this is Google's public STUN; a self-hosted coturn can replace it entirely (`HYBRIDP2P_PUBLIC_STUN=0`), see [DEPLOY.md §6](DEPLOY.md). The serverless Pure P2P mode has no server to ask and uses public STUN.
* **Direct P2P UDP:** Using the gathered ICE candidates, the clients negotiate a direct UDP session (WebRTC). On most home networks this lets audio/video flow directly between devices; behind carrier-grade or symmetric NAT a TURN relay is needed.
* **Zero Server Media Burden:** The main server (`server.py`) acts purely as a routing channel for the initialization handshakes (SDP Offer/Answer and ICE candidates) and maintains no contact with the actual media stream.

### 2. TURN Alternative / Fallback
For scenarios where both devices are restricted behind strict symmetric NAT firewalls (common in secure enterprise environments or specific carrier networks) where direct P2P is blocked:
* **Optional TURN Relay:** The application is architected to seamlessly fall back to a TURN server (like a self-hosted `coturn` instance or an external provider like Metered TURN).
* **Zero-Knowledge Relay:** Even when routed through a TURN server, the relay only passes encrypted packets. The server cannot read the media stream as it does not possess the decryption keys.

### 3. Media Cryptography & Privacy (DTLS-SRTP)
* **Standard E2EE:** The media streams are encrypted using **DTLS-SRTP** (Datagram Transport Layer Security - Secure Real-time Transport Protocol), a WebRTC native security suite.
* **ISP Protection:** Internet Service Providers (ISPs) and network operators can only monitor that a connection exists and estimate data volumes. They are mathematically incapable of listening to the calls or accessing video feeds.

### 4. Audio Processing & Planned Quality Adaptation
* **Implemented:** the web client requests WebRTC's echo cancellation (AEC), noise suppression (ANS) and automatic gain control (AGC) for the microphone.
* **Adaptive quality on weak links:** every 2 s the call reads packet loss and round-trip time from `getStats()`. Sustained loss or delay steps video down (browser: 720p@30 → 480p@24 → 360p@15 → 180p@10; desktop: 640×480@15 → … → 160×120@8) and a stable link steps it back up, with back-off so a borderline link does not flap. Audio is never reduced and gets high network priority. The same rule runs on desktop, the web client and `serverless.html` (KNOWN_ISSUES §10).
* **Planned:** preferring hardware-accelerated codecs.

---

## 🛠️ Tech Stack & Directory Structure

* **Client:** Python 3.x, [Flet](https://flet.dev) (UI Framework based on Flutter), `requests` (REST), `websockets` (real-time).
* **Server:** Python 3.x, [FastAPI](https://fastapi.tiangolo.com) (Asynchronous Web Framework), Uvicorn (ASGI Server), SQLite (Relay and Offline Queue).
* **Cryptography:** `cryptography` (PyCA - Python Cryptography Authority).

### File Structure
```
HybridP2P-Messenger/
├── server.py              # Thin entry point — launches server/main.py
├── server/                # FastAPI relay server package
│   ├── main.py            # App instantiation, WebSocket endpoint & dispatch
│   ├── config.py          # Env vars, CORS/host allowlists, TURN settings
│   ├── database.py        # SQLite schema & aiosqlite session management
│   ├── auth.py             # X-Signature request verification
│   ├── websocket_manager.py # ConnectionManager, online-user tracking
│   └── routes/            # APIRouters: users, messages, groups, voip
├── client.py              # Thin entry point: shows the loader at once, imports desktop/app.py in the background
├── serverless_client.py   # Starts straight into serverless mode (no server contact at all)
├── desktop/                # Flet desktop client package (mixins on MessengerApp)
│   ├── app.py              # MessengerApp: combines all mixins, builds the shared controls
│   ├── brand_loader.py     # Animated chain loader (ChainLoader, BusyOverlay, startup splash)
│   ├── p2p_verify.py       # Safety-number view, verification badge/dialog, strict-mode helpers
│   ├── net_config.py       # Server URL (http/https, ws/wss) state, file-type helpers
│   ├── tls_pin.py          # Certificate pinning for self-signed (IP-only) servers
│   ├── theme.py            # Dark/light palette — the ONLY place hex colors live (C.accent, C.text …)
│   ├── settings_store.py   # Device-wide prefs (theme, notification sound, link previews) in settings.json
│   ├── notify.py           # Synthesized new-message sound (sounddevice)
│   ├── voice.py            # Voice messages: record, Opus encode/decode, playback, local media store
│   ├── avatar.py           # E2EE profile photos: normalize (128px JPEG, strips EXIF), signing data
│   ├── linkpreview.py      # Sender-side link previews: SSRF-guarded fetch, OG parsing, sanitize
│   ├── voip_tracks.py       # MicrophoneTrack/AudioPlayer/CameraTrack (aiortc)
│   ├── bubbles.py           # Message/file/system chat bubble builders
│   ├── rest_client.py       # Signed REST requests, key init/registration
│   ├── chat_logic.py         # Chat data, ephemeral mode, file staging
│   ├── ws_client.py          # WebSocket listener & dispatch, REST fallback
│   ├── ui_components.py      # log_status, clipboard, read receipts
│   ├── login_screen.py       # Login flow & key import
│   ├── inbox_screen.py       # Chat list, new-chat/group/settings dialogs
│   ├── chat_screen.py        # Active chat: connect, send, recipient status
│   ├── pure_p2p.py           # Serverless connection dialog (signed one-time codes)
│   ├── p2p_core.py           # Serverless core: signed codes, identity check, data-channel protocol
│   ├── p2p_chat.py           # Serverless chat + file transfer window
│   ├── p2p_files.py          # Serverless file transfer (accept, chunks, SHA-256, safe names)
│   ├── serverless_screen.py  # Server-free start screen (identity, contacts, contact cards)
│   └── call_screen.py        # Server-mediated VoIP call screen & WebRTC
├── static/                # Web client (served by the relay at /)
│   ├── serverless.html    # Single-file serverless page for phones (no server, shareable as a file)
│   ├── index.html, css/   # Markup and styles (theme tokens, light/dark)
│   ├── js/                # ES modules: app, ui, ws, crypto, db, avatar, voice, linkpreview, prefs, voip, state, safe (escaping helpers, image MIME allowlist)
│   ├── manifest.webmanifest, icons/  # PWA (installable app)
│   └── sw.js              # Network-first service worker (offline app shell)
├── assets/brand/          # Brand sources and make_icons.py (icons, .ico, Android, splash): python assets/brand/make_icons.py all splash
├── crypto_utils.py        # RSA/AES key pair generation, E2EE encryption/decryption
├── message_store.py       # Client-side SQLite for message logs and keys
├── Dockerfile             # Relay server image (server-only dependencies, non-root)
├── docker-compose.yml     # Production: app + Caddy (TLS) + optional coturn
├── docker-compose.demo.yml # Demo via Cloudflare Tunnel (no ports, no domain needed)
├── deploy/                # Caddyfile, gen_cert.py (self-signed cert for IP-only mode)
├── .env.example           # Deployment settings with step-by-step comments
├── DEPLOY.md              # Self-hosting guide (Turkish)
├── android/               # Android app wrapping static/serverless.html (Java, debug-signed for now)
├── requirements.txt       # Desktop client + server dependencies
├── requirements-server.txt # Server-only dependencies (Docker image)
├── progress.md            # Feature checklist and current status
└── futures.md             # Long-term feature roadmap
```

---

## 🚀 Getting Started

### Prebuilt Windows Desktop Binary
Prebuilt Windows `.exe` binaries (`HybridP2P-Messenger.exe` with `SHA256SUMS.txt`) are available under [GitHub Releases](https://github.com/erkinavcii/HybridP2P-Messenger/releases/latest) — download and run directly without installing Python.

### 1. Installation (From Source)
Install the required packages:
```bash
pip install -r requirements.txt
```

### 2. Running the Relay Server
Start the FastAPI server:
```bash
python server.py
```
The server will run on `http://127.0.0.1:8000`. You can inspect the interactive documentation at `http://127.0.0.1:8000/docs`.
Auto-reload on code changes is off by default (production-safe); for development use `HYBRIDP2P_RELOAD=1 python server.py`.

### 3. Running the Client
Open two separate terminals and launch the messenger client for different users:
```bash
# In terminal 1 (User 1)
python client.py

# In terminal 2 (User 2)
python client.py
```
The clients will automatically generate their RSA-4096 keys under `~/.hybridp2p_messenger/` on the first launch, register their public keys to the server, and open the chat dashboard.

### 4. Dynamic Server Configuration (GUI)
* When launching the client, the login screen includes a **Server Address** field (defaults to `127.0.0.1:8000`).
* To connect clients across different machines on the same local network (LAN) or over the internet, simply input the server's IP address and port (e.g., `192.168.1.50:8000`) in the login view before clicking **Sign In**.

### 5. Using the E2EE Web Messenger (Web Client)
The server automatically hosts a self-contained, browser-side Zero-Knowledge E2EE Web Client directly at the root path (`/`).

* **Localhost Access:** Simply open your web browser and navigate to `http://127.0.0.1:8000/`.
* **Feature Parity:** The Web Client supports E2EE messaging with signed direct messages, file/image sharing (with inline image rendering), view-once media, chat history search, real-time online/offline statuses, E2EE read receipts, typing indicator, date separators, notification sound, a light/dark theme (sidebar buttons) message edit and delete-for-everyone, end-to-end encrypted profile photos, a contacts dialog with fingerprints, voice messages and incoming link preview cards — all on the same signed protocols as the desktop, so both clients interoperate. The web client shows link previews but cannot generate them (browsers cannot read other sites because of CORS), and Chrome records voice as WebM/Opus, which the desktop also accepts.
* **Updates:** the server sends the web client with `Cache-Control: no-cache`, so browsers revalidate on every load and never run stale JavaScript after an upgrade.
* **Private Key Import & Export (Device/Account Transfer):**
  * To log in as your existing desktop user on the Web Client, click **Import existing Private Key (.pem)** on the web login screen, and paste your private key PEM. The client will derive your public key using WebCrypto SubtleCrypto and authenticate securely.
  * You can retrieve your private key from the Web Client anytime by clicking the key icon (`🔑`) in the sidebar header to copy/backup it.

### 6. Building the Android App (serverless only)
Needs the Android SDK and a JDK 17–21 (Android Studio's bundled one works). The page is copied from `static/serverless.html` at build time, so there is a single source.
```bash
cd android && ./gradlew assembleDebug
```
The APK is `android/app/build/outputs/apk/debug/app-debug.apk` (debug-signed: fine for testing and side-loading, not for a store release). Install it with `adb install -r` or by opening the file on the phone. See KNOWN_ISSUES §11 for what was verified.

### Running the Tests
```bash
pip install -r requirements-dev.txt
python -m pytest
```
Each test session starts its own relay server on a free port with a throwaway database and isolated key directory, so it never touches `relay_server.db` or `~/.hybridp2p_messenger/`. No server needs to be running beforehand. The suite covers the crypto primitives, the username rule, WebSocket/REST message size limits, and 1:1 signature verification — including a regression check that the `signature` field survives every server delivery path (live relay, offline queue on reconnect, `/api/fetch_messages`, `/api/send_ws_fallback`).

> The older `test_features.py` / `test_integration.py` in the repo root are manual scripts that hit an already-running server at import time; `pytest.ini` restricts collection to `tests/` so they are not picked up.

### Message Size Limit
A single WebSocket or REST-fallback message is capped at 256 KB (`HYBRIDP2P_MAX_WS_MESSAGE_SIZE`). Oversized or malformed frames are rejected with an `error` frame and the connection stays open; frames above twice the limit are cut off at the protocol level before being buffered. Files are not affected — they go through `/api/upload_file` with their own 10 MB limit.

### Queue, Rate and Retention Limits
The relay keeps undelivered data only for a bounded time and size. Every limit can be changed with an environment variable:

| Variable | Default | What it limits |
|---|---|---|
| `HYBRIDP2P_QUEUE_MAX_PER_RECIPIENT` | 5000 | Offline queue entries waiting for one recipient |
| `HYBRIDP2P_QUEUE_MAX_PER_SENDER` | 1000 | Entries one sender may have waiting for one recipient |
| `HYBRIDP2P_OFFLINE_TTL_DAYS` | 30 | Days an undelivered queue entry is kept |
| `HYBRIDP2P_FILE_TTL_DAYS` | 14 | Days an undownloaded file is kept |
| `HYBRIDP2P_FILE_MAX_BYTES_PER_SENDER` | 200 MB | Undownloaded file data one sender may have on the server |
| `HYBRIDP2P_CLEANUP_INTERVAL` | 3600 s | How often expired entries are deleted |
| `HYBRIDP2P_WS_RATE` / `HYBRIDP2P_WS_BURST` | 20/s, 120 | WebSocket frames per connection (token bucket) |

Messages to an unregistered user are refused (`rejected_unknown_recipient`, REST 404); a full queue gives `rejected_queue_full` (REST 429); a flooding connection gets an `error` frame with code `rate_limited` and stays open. A signed REST request is accepted only once inside its 5-minute window. The SQLite database runs in WAL mode.

### 6. Hosting Your Own E2EE Server (LAN & Internet Access)

**For a real deployment, see [DEPLOY.md](DEPLOY.md)**: one `docker compose up` gives you the relay, the web client and automatic HTTPS (Caddy). Two TLS modes, chosen with a single line in `.env`:
* **Domain + Let's Encrypt** — no browser warnings.
* **IP only + self-signed certificate** — no domain or certificate authority needed (censorship-resistant). The desktop client pins the certificate's SHA-256 fingerprint and refuses to connect if it changes (possible MITM).

Optional: your own STUN/TURN server (coturn) for calls, so nothing depends on Google; a free Cloudflare Tunnel demo; installable PWA. The methods below are quick ways to try it without Docker.

You can turn your local PC into an active web messenger server for clients on other networks or mobile/browser devices:

#### Method A: Local Network (LAN) Hosting
1. Find your hosting PC's local IP address (e.g., run `ipconfig` on Windows, or `ifconfig` / `ip a` on Linux/macOS) — let's say it is `192.168.1.100`.
2. Run the server on your PC (`python server.py`).
3. Any device (phone, laptop) on the same Wi-Fi/local network can access the Web Client by entering `http://192.168.1.100:8000/` in their web browser, or configure their desktop client to use `192.168.1.100:8000` as the **Server Address**.

#### Method B: Public Internet Tunneling (Using Ngrok)
To allow users outside your local network (anywhere in the world) to connect to your local server without complex port forwarding configurations:
1. Download and install [ngrok](https://ngrok.com/).
2. Start your local relay server:
   ```bash
   python server.py
   ```
3. Expose port `8000` to the internet:
   ```bash
   ngrok http 8000
   ```
4. Ngrok will generate a secure public HTTPS URL (e.g., `https://xxxx-xx-xx.ngrok-free.app`).
5. Share this URL with your friends! They can open it directly in their browser to load the E2EE Web Client, or type the full URL including `https://` (e.g., `https://xxxx-xx-xx.ngrok-free.app`) in the **Server Address** field of the desktop client.
   * *Note:* The Web Client automatically connects its WebSockets dynamically to the hosting origin (secure or insecure), allowing zero-configuration E2EE out-of-the-box.

---

## 📜 License

HybridP2P Messenger is free software, licensed under the **GNU Affero General Public License v3.0** ([LICENSE](LICENSE)).

You may use, study, modify and share it. If you run a modified version as a network service (for example a relay server other people connect to), the AGPL requires you to offer those users the source code of your modified version. This keeps every self-hosted instance as open as the original.
