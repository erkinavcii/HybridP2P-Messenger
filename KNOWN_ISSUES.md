# Bilinen Sorunlar ve Çözüm Önerileri (Known Issues & Proposed Solutions)

Bu dosya, HybridP2P-Messenger projesindeki bilinen kararsızlıkları, Flet ve Flutter mimarisinden kaynaklanan arayüz güncellenmeme sorunlarını ve bunlara yönelik çözüm önerilerini içermektedir.

---

## 1. Flet Arayüzünün Arka Plan Thread'lerinde Güncellenmemesi (UI Freezing)

### Sorun Açıklaması
İstemci (`client.py`) çalışırken, bazı arayüz güncellemeleri ekranda anında görünmemektedir. Kullanıcının arayüze tıklaması, fareyi oynatması veya pencere odağını değiştirmesi durumunda arayüz aniden güncellenmektedir. Bu durum iki ana senaryoda kendini göstermektedir:
1. **Giriş Ekranı Takılması:** Giriş yap butonuna basıldıktan sonra arka planda giriş işlemleri tamamlanır ve `show_inbox_screen()` çağrılır. Ancak arayüz "Signing in..." aşamasında takılı kalır. Kullanıcı ekrana tıklayana veya pencereyi odağa alana kadar gelen kutusu (inbox) ekranına geçiş yapılmaz.
2. **Arama Sayacının Durması:** Sesli/görüntülü arama bağlandıktan sonra süre sayacı (`00:01`, `00:02` vb.) arka planda ilerlese de ekranda güncellenmez. Kullanıcı odağı başka bir pencereye kaydırıp geri geldiğinde süre güncellenir ancak tekrar sabit kalır.

### Kök Neden Analizi (Root Cause)
Flet, Python ve Flutter arasında bir WebSocket köprüsü kurarak çalışır. Windows masaüstü ortamında Flutter, Win32 pencere mesaj döngüsünü (message pump) kullanır.
* Flet arayüzünde bir buton tıklaması gibi olaylar doğrudan Flet'in ana event loop'unda çalışır ve `page.update()` çağrıldığında Win32 mesaj döngüsü tetiklenerek ekran yeniden çizilir.
* Ancak, `client.py` içerisindeki giriş işlem (`do_login`) ayrı bir `threading.Thread` içinde, arama sayacı döngüsü (`_call_timer_loop`) ise WebSocket dinleyicisinin event loop'u olan `ws_loop` üzerinde çalışmaktadır.
* Bu arka plan thread veya harici event loop'lardan doğrudan `page.update()` çağrıldığında, güncelleme verileri kuyruğa eklenir fakat Flutter'ın Win32 penceresine "yeniden çizim (repaint)" sinyali gönderilmez. Bu yüzden arayüz, kullanıcı bir işletim sistemi olayı (tıklama, odaklanma vb.) tetikleyene kadar eski halinde kalır.

### Etkilenen Kod Satırları (Güncel: `desktop/` paketi — bkz. Bölüm 4)
* **Giriş İşlemi:** `do_login` artık `desktop/login_screen.py` içinde (`LoginScreenMixin.on_login_click`), `threading.Thread` ile başlatılıyor ve `page.run_task(login_success_ui)` üzerinden `show_inbox_screen()`'e geçiyor.
* **Arama Sayacı:** `_call_timer_loop` artık `desktop/call_screen.py` içinde (`CallScreenMixin._call_timer_loop`), her adımda `run_on_ui(...)` ile sarmalı çalışıyor.
* **Durum:** Bu iki nokta da **zaten düzeltilmiş** halde bulundu — 2026-07-22'deki modülerleştirme sırasında yapılan tam kod taramasında hem `do_login`/`login_success_ui` hem `_call_timer_loop`'un `page.run_task`/`run_on_ui` ile doğru şekilde sarmalandığı doğrulandı. Aşağıdaki çözüm önerileri artık tarihsel referans niteliğindedir.
* **Diğer Potansiyel Noktalar:**
  - [x] `do_download` (Dosya indirme thread'i) — `desktop/bubbles.py`
  - [x] `do_rest` (API istekleri thread'i) — `desktop/ws_client.py`
  - [x] `do_file_upload_and_send` (Dosya yükleme thread'i) — `desktop/chat_screen.py`
  - [x] `do_rekey` / `do_create` / `do_leave` (Grup işlemleri thread'leri) — `desktop/inbox_screen.py`
  - [x] `check_recipient_status_loop` (Kullanıcı durum kontrolü) — `desktop/chat_screen.py`
  - [x] `_update_ephemeral_ui` — **2026-07-22'de bulunan ve düzeltilen canlı bir örnek**: bu fonksiyon `page.update()`'i doğrudan çağırıyordu ve `sync_chat_settings` üzerinden `background_sync` thread'inden (arka plan thread'i) tetiklenebiliyordu — aynı donma sınıfının belgelenmemiş bir örneğiydi. `desktop/chat_logic.py`'de `run_on_ui(...)` ile sarmalanarak düzeltildi.

### Çözüm Önerileri ve Strateji

#### Çözüm Önerisi A: Güvenli Arayüz Güncelleme Fonksiyonu (`safe_update`)
Flet'in `page.run_task(coroutine)` metodu, verilen coroutine'i Flet'in kendi ana event loop'unda thread-safe olarak çalıştırır ve Win32 mesaj döngüsünü tetikler. Arka plan işlemlerindeki `page.update()` çağrılarını bu yöntemle sarmalayabiliriz.

```python
def safe_update():
    async def _update():
        page.update()
    page.run_task(_update)
```
* **Artıları:** Mevcut kodu minimum ölçüde değiştirir. `page.update()` çağrılarını doğrudan `safe_update()` ile değiştirerek hızlıca uygulanabilir.
* **Eksileri:** Bu çözüm sadece arayüzün "çizilmesini" (rendering) Flet loop'una taşır. Ancak UI durumunu (state) değiştiren asıl mantık hâlâ arka plan thread'inde çalışmaya devam eder. Bu durum, özellikle karmaşık ekran geçişlerinde yarış durumu (race condition) veya thread-safety riskleri doğurabilir.

#### Çözüm Önerisi B: Hedefli `page.run_task` Kullanımı (Tavsiye Edilen Asıl Yaklaşım)
Arayüz bileşenlerini güncelleyen ve ardından sayfa yenilemesi tetikleyen mantık bloklarını (logic) bir bütün olarak Flet'in kendi event loop'unda çalıştırmaktır.

* **Giriş ekranı geçişi için:**
  ```python
  async def transition_to_inbox():
      show_inbox_screen()
      sync_chat_settings()
      sync_user_groups_from_server()
      fetch_offline_messages()
      start_websocket_listener()
  page.run_task(transition_to_inbox)
  ```
* **Arama sayacı için:**
  ```python
  async def update_timer_ui(val: str):
      call_timer_text.value = val
      page.update()
  
  # Sayaç döngüsünde (ws_loop/arka planda):
  page.run_task(update_timer_ui, f"{mins:02d}:{secs:02d}")
  ```
* **Artıları:** Hem veri durum mutasyonları (state changes) hem de render tetiklemeleri Flet'in kendi event loop'unda senkronize şekilde yürütülür. Race condition olasılığını sıfıra indirir.

---

### İmplementasyon ve Yol Haritası (Karma Strateji)

Tüm `page.update()` çağrılarını körü körüne tek bir yönteme dönüştürmek yerine, veri ve geçiş karmaşıklığına göre iki yöntemi bir arada kullanmak en sağlıklı yaklaşımdır:

1. **Periyodik ve Basit UI Güncellemeleri (Sayaç vb.):**
   * Durum (state) oldukça basittir (sadece süre string'i güncellenir). Bu nedenle **Çözüm A (safe_update)** veya basit bir **hedefli run_task** yeterlidir.
2. **Karmaşık Ekran ve Durum Geçişleri (Giriş Yapma vb.):**
   * Birden fazla kontrolün durumu değişir, yeni ekran eklenir, eski ekran temizlenir. Sıralama ve thread-safety kritik olduğundan **Çözüm B (Hedefli run_task)** kullanılması zorunludur.
3. **Diğer Arka Plan İşlemleri (`do_download`, `do_rest` vb.):**
   * UI bileşeni oluşturulup/güncellenip hemen ardından `update()` çağrılıyorsa, arayüzün tutarlılığı için **Çözüm B** ile event loop'a taşınmalıdır.

#### Uygulama Adımları
1. **Adım 1:** En izole ve basit olan **Arama Sayacı** sorununu çözerek işe başlayın. Çözümü uyguladıktan sonra sayaç akışını gözlemleyin.
2. **Adım 2:** Sayacın düzgün aktığı teyit edildikten sonra, daha kritik olan **Giriş Geçişi** sorununu Çözüm B ile düzeltin.
3. **Adım 3:** Diğer arka plan işlemlerindeki `page.update()` noktalarını tek tek test ederek iyileştirin.

---

## 2. Görüntülü Aramada Kırmızı Ekran ve Image `src` Hatası

### Sorun Açıklaması
Görüntülü arama sırasında veya sonrasında Flet arayüzünde kırmızı hata ekranı belirmekte ve konsolda şu hata çıktı olarak görünmektedir:
`AssertionError: A valid src or src_base64 value must be specified.`

### Kök Neden Analizi (Root Cause)
Flet'in `ft.Image` kontrolü, serialize edilirken ya geçerli bir `src` (URL/dosya yolu) ya da `src_base64` (Base64 kodlu veri) parametresine ihtiyaç duyar.
Arama sonlandırıldığında çağrılan `cleanup_call()` fonksiyonu (Satır 3736-3739 arası) video önizleme bileşenlerini temizlemek için aşağıdaki atamaları yapmaktadır:
```python
local_video_preview.src_base64 = None
remote_video_view.src_base64 = None
```
Bu sırada `src` niteliği de boş veya tanımsız kaldığı için, Flet `page.update()` esnasında bileşen görünmez (`visible = False`) olsa dahi bileşenin durumunu doğrulamaya (validate) çalışır ve hata fırlatır.

### Çözüm Önerisi
`cleanup_call()` içinde `src_base64` değerini `None` yapmak yerine, başlangıçta tanımlanan şeffaf 1x1 piksel GIF görselini (`transparent_placeholder`) atamak bu sorunu çözer.

```python
# Örnek Çözüm:
local_video_preview.src_base64 = None
local_video_preview.src = transparent_placeholder
local_video_preview.visible = False

remote_video_view.src_base64 = None
remote_video_view.src = transparent_placeholder
remote_video_view.visible = False
```

---

## 3. WebSocket Kütüphane Sürüm Uyuşmazlığı (`websockets.open` Kaldırılması)

### Sorun Açıklaması
Yeni `websockets` (v14.0+) sürümlerinde `websockets.open` kullanımı kaldırılmıştır (deprecated). Bu durum istemcinin sunucuya bağlanırken çökmesine sebep olmaktaydı.

### Çözüm Durumu
Bu sorun `client.py` içerisinde `websockets.open` çağrısı yerine `websockets.connect` kullanılarak düzeltilmiştir. `requirements.txt` dosyasında `websockets>=13.0` olarak güncellenerek geriye dönük uyumluluk güvenceye alınmıştır.

---

## 4. `client.py` Modülerleştirmesi (2026-07-22) ve Yeni Bulgular

`client.py` (4372 satır, ~80 iç içe closure) `server/` paketiyle aynı desende bir `desktop/` paketine bölündü (bkz. README.md "File Structure" ve `agents.md` §5.2). Python'da closure'lar dosyalar arası bölünemediği için mixin+tek-sınıf yaklaşımı kullanıldı: `client.py` artık sadece `MessengerApp` sınıfını kurup `state` ve ~47 paylaşılan UI kontrolünü `self.` özniteliği olarak tanımlayan ince bir giriş noktası. Detaylı plan ve dosya haritası: `.claude/plans/reflective-splashing-leaf.md`.

Bu iş sırasında tam kod taraması yapılırken iki bulgu ortaya çıktı:

### 4.1 — Düzeltildi: `_update_ephemeral_ui`'da sarmalanmamış `page.update()`
Bölüm 1'deki not güncellendi, bkz. yukarısı.

### 4.2 — ✅ Çözüldü (2026-10-08, S1): Pure P2P ile `ws_loop` arasında yarış penceresi
Sunucusuz bağlantılar artık sunucu WebSocket'inin loop'unu (`state["ws_loop"]`) kullanmıyor; `desktop/p2p_core.py` kendi arka plan loop'unu kuruyor (`get_loop()` / `run()`). `cleanup_call()` hangi loop'ta açıldıysa (`state["call_loop"]`) bağlantıyı orada kapatıyor. Yarış penceresi ortadan kalktı ve sunucu yokken kullanım (S2) için engel kalmadı.

### 4.3 — ✅ Çözüldü (2026-10-08, S1): Pure P2P kimlik doğrulaması
Eskiden bağlantı kodları imzasızdı: kodu taşıyan kanalda araya giren biri kodu kendi koduyla değiştirip iki tarafla da (DTLS uçtan uca şifreli olsa bile) kendisi konuşabilirdi. Artık `h2` kodları gönderenin RSA kimlik anahtarıyla imzalı; imza SDP'nin tamamını (dolayısıyla DTLS parmak izini) ve cevap kodunda yanıtlanan teklifin özetini kapsıyor. Karşı taraf rehberle karşılaştırılıyor (doğrulandı / yeni / anahtar değişmiş → engel / imza geçersiz → engel). Eski `z1`/`v1` kodlar yalnızca uyarıyla ve yalnızca aramalar için kabul ediliyor. Ayrıntı: `desktop/p2p_core.py` başlığı.

**Kalan sınırlar:**
- İmzalı kod ~2,8 KB: QR'ın en büyük boyutuna ancak sığıyor, ekrandan okutmak zor olabilir; kopyala-yapıştır her zaman çalışır.
- Sunucusuz modda STUN seçimi var (S4, §9); varsayılan hâlâ herkese açık Google + Cloudflare STUN.
- Ana web istemcisi (`index.html`) sunucusuz modda `h2` kodlarını yalnızca aramalar için okuyor, kimliği doğrulamıyor. Tarayıcıda sunucusuz mesajlaşma/dosya için `serverless.html` kullanılmalı (S3: tam doğrulama, mesaj, dosya).
- `serverless.html` sesli/görüntülü arama (S3b, 2026-10-09): masaüstüyle aynı kodlar ve modlar; ön/arka kamera, mikrofon/kamera kapatma, ekranı açık tutma. Emülatörde (Pixel, Chrome, emüle kamera) masaüstü tarafıyla — aiortc, sentetik ses/görüntü — iki yönde doğrulandı; gerçek masaüstü mikrofon/kamerasıyla ve gerçek telefonda denenmedi. Görüşme sırasında yazışma yok (masaüstünün arama modunda veri kanalı yok). Eski biçim (z1/v1, imzasız) kodlar sayfada hiç kabul edilmez. Karşı taraf kapatınca telefon bunu bağlantı koptuktan ~8 sn sonra gösterir (WebRTC'de "kapattım" sinyali yok). Tarayıcıda alınan/gönderilen dosya en fazla 256 MB (dosya bellekte tutulur). QR'ı kamerayla okutma yalnızca BarcodeDetector'ı olan tarayıcılarda (Android Chrome); iPhone'da kopyala/paylaş kullanılır. Sayfa dosyadan (`file://`) açıldığında Chrome bunu güvenli sayar; bazı mobil dosya yöneticileri sayfayı güvenli olmayan bir bağlamda açabilir — o durumda şifreleme API'si çalışmaz ve sayfa kimlik üretemez (gerçek telefonda test edilmedi; Android emülatöründe — Pixel, Chrome — localhost üzerinden uçtan uca doğrulandı: kimlik, imzalı kod takası, iki yönde mesaj ve dosya).
- Dosya aktarımı (S1b): yalnızca iki taraf da açıkken; yarıda kesilirse kaldığı yerden devam etmez (yeniden gönderilmeli). aiortc'nin veri kanalı hızı sınırlıdır — çok büyük dosyalar (yüzlerce MB) yavaş olabilir. Sohbet geçmişine dosyanın kendisi değil, yalnızca "gönderildi/alındı" kaydı düşer.

---

## 6. Mesaj Düzenleme/Silme — Bilinen Sınırlar (2026-10-06)

- **Eski mesajlar:** `msg_uid` özelliğinden önce gönderilmiş mesajların kararlı kimliği yok; düzenlenemez/silinemez (⋮ menüsü görünmez).
- **Ephemeral sohbetler:** mesajlar diske yazılmadığı için düzenlenecek kayıt yok; menü gösterilmez. Gelen düzenleme/silme ephemeral sohbette uygulanmaz.
- **Gruplar ve tek görünümlük mesajlar:** kapsam dışı (v1 yalnızca birebir, kalıcı metin mesajları).
- **Karşı taraf eski sürümse:** düzenleme/silme çerçevelerini yok sayar; değişiklik yalnızca sizin tarafınızda görünür.
- **"Herkesten sil" bir garanti değildir:** alıcı mesajı silinmeden önce okumuş, kopyalamış veya ekran görüntüsü almış olabilir; değiştirilmiş bir istemci silme isteğini uygulamayabilir. Bu, tüm mesajlaşma uygulamaları için geçerlidir.
- **Web istemcisi:** destekliyor (W3, 2026-10-06) — aynı protokol, masaüstüyle birlikte çalışır. Web'de mesajlar IndexedDB'deki sohbet kaydında düzenlenir/silinir.

---

## 7. Link Önizleme — Bilinen Sınırlar (2026-10-06)

- **Site gönderenin IP'sini görür:** önizlemeyi gönderen çektiği için kaçınılmaz. Ayarlardan ("Link önizleme") kapatılabilir; Tor modu gelirse çekim de onun üzerinden yapılmalı.
- **İçerik gönderenin beyanıdır:** imza önizlemenin o kişiden geldiğini kanıtlar, sayfanın gerçekten öyle olduğunu kanıtlamaz. Kötü niyetli bir kişi, linkin gittiği yerden farklı bir başlık veya resim gösterebilir. Kartta alan adı gösterilir; tıklanınca açılan adres mesajdaki URL'dir.
- **Gecikme:** önizleme hazırlanırken (en fazla ~8 sn) o mesaj ve arkasındaki birebir mesajlar sırayla bekler; sıra bozulmaz, ekranda mesaj hemen görünür.
- **Düzenleme önizlemeyi kaldırır:** düzenlenen mesajın eski önizlemesi her iki tarafta silinir, yenisi üretilmez.
- **DNS yeniden bağlama (rebinding):** adres kontrolü ile bağlantı arasında DNS yanıtı değişirse koruma teorik olarak aşılabilir. Pratikte risk düşük; tam çözüm, kontrol edilen IP'ye doğrudan bağlanmaktır.
- **Kapsam dışı:** gruplar ve tek görünümlük mesajlar.
- **Web istemcisi yalnızca gösterir:** gelen önizlemeyi doğrular, temizler ve kart olarak gösterir; kendisi üretemez (tarayıcı CORS nedeniyle başka sitenin sayfasını okuyamaz). Web'den gönderilen linkler önizlemesiz gider.
- **Sesli mesaj biçimi (web):** Chrome yalnızca WebM/Opus kaydedebildiği için web `voice-…webm` gönderir; masaüstü iki uzantıyı da tanır, eski masaüstü sürümleri `.webm`'i sıradan dosya olarak gösterir. Ogg/Opus oynatma tarayıcı desteğine bağlıdır (Chrome/Firefox/Edge oynatır; eski Safari sürümleri oynatamayabilir).

---

## 5. Birebir Mesaj İmzalama — Web Paritesi (2026-07-25, güncellendi 2026-10-06)

✅ **Kapatıldı:** web istemcisi (`static/js/`) artık birebir mesajları masaüstüyle aynı biçimde (`{sender}:{recipient}:{encrypted_payload}`, RSA-PSS) imzalıyor ve hem canlı hem çevrimdışı yolda aynı kurallarla doğruluyor. Kişi başına "imzalıyor" bayrağı IndexedDB `keys` deposunda `signs_<kullanıcı>` olarak tutuluyor.

Doğrulama hâlâ geçiş kuralıyla çalışıyor:

| Gönderenin durumu | Davranış |
|---|---|
| Geçerli imza | Kabul + kişi "imzalıyor" olarak işaretlenir |
| Geçersiz imza | **Reddedilir** + uyarı gösterilir |
| İmza yok, kişi daha önce hiç imzalamamış | Kabul (eski istemci sürümleri için) |
| İmza yok, kişi daha önce imzalamış | **Reddedilir** (downgrade saldırısı) |

### Kalan açık nokta
- **Zorunlu doğrulama:** iki istemci de imzaladığına göre "imza yoksa ve kişi hiç imzalamamışsa kabul et" kuralı kaldırılabilir. Bu, güncellenmemiş istemcilerden gelen mesajları reddetmek demek; bilinçli bir karar olarak ayrıca verilmeli.
- **Web uyarısı kalıcı değil:** masaüstü engellenen mesaj uyarısını sohbet geçmişine yazıyor; web yalnızca o an açık sohbette gösteriyor. (Grup anahtarı uyarıları bunun dışında: web artık sistem mesajlarını kalıcı yazıyor, bkz. §12.2.)

**Not:** Grup mesajlarında imza zaten **zorunlu** (imzasız/geçersiz grup mesajı her zaman reddediliyor).

---

## 8. Deployment — Docker ile Henüz Doğrulanmadı (2026-10-07)

**Durum: BEKLEMEDE.** Geliştirme makinesinde Docker kurulu olmadığı için aşağıdakiler yazıldı ve testlerle kısmen doğrulandı, ama **Docker'da hiç çalıştırılmadı**. Kullanıcı kararı: deployment işleri (D1–D5, PWA, belgeler) bittikten sonra Docker Desktop kurulup topluca test edilecek.

Docker olmadan doğrulananlar (pytest): üretim giriş noktası (`python server.py`), vekil arkasında gerçek istemci IP'si / sahte `X-Forwarded-For` reddi, `deploy/gen_cert.py` sertifika üretimi ve TLS el sıkışması, masaüstü https/wss + parmak izi sabitleme (gerçek uvicorn TLS sunucusuyla uçtan uca).

**Docker kurulunca yapılacak test listesi:**
1. `docker compose build` — imaj derleniyor mu, boyutu makul mü (yalnızca `requirements-server.txt`).
2. B modu (yalnızca IP): `.env` → `HYBRIDP2P_SITE=127.0.0.1`; `docker compose up -d`; `docker compose logs certgen` parmak izini yazıyor mu; tarayıcı `https://127.0.0.1` (uyarı sonrası) çalışıyor mu; masaüstü parmak iziyle bağlanıyor mu; WebSocket `wss://` üzerinden geçiyor mu.
3. Caddyfile: `{$HYBRIDP2P_TLS}` iki argümana (cert + key) doğru açılıyor mu; HTTP→HTTPS yönlendirmesi.
4. Kalıcılık: `docker compose down && up` sonrası kullanıcılar/kuyruk duruyor mu (`data` volume); sertifika değişmiyor mu (`certs` volume).
5. Konteyner sağlık kontrolü (`/health`) ve root olmayan kullanıcıyla `/data` yazma izni.
6. Rate limit Caddy arkasında istemci başına mı çalışıyor (`HYBRIDP2P_FORWARDED_ALLOW_IPS=*`).
7. `env_file: required: false` sözdizimi Docker Compose v2.24+ ister — eski sürümde hata verirse belgeye yazılmalı.
8. coturn profili (D5): `COMPOSE_PROFILES=turn` ile başlıyor mu; iki farklı ağdan (biri mobil veri) arama TURN üzerinden kuruluyor mu; özel IP'lere aktarım reddediliyor mu.
9. Cloudflare Tunnel demosu (D4) — eklendiğinde.
10. **PWA (D3), gerçek Chrome/Edge ile:** Claude'un gömülü tarayıcı paneli service worker kaydına izin vermiyor ("unknown error when fetching the script"), bu yüzden orada doğrulanamadı. Kontrol: adres çubuğunda "Uygulamayı yükle" çıkıyor mu; kurulan uygulama ayrı pencerede açılıyor mu; sunucu kapatılınca arayüz önbellekten açılıyor mu (bağlantı yok uyarısıyla); sunucu açılınca yeni sürüm hemen geliyor mu (önce-ağ politikası). pytest yalnızca manifest/ikonları ve önbellek listesinin eksiksiz ve sunulabilir olduğunu doğrular.

---

## 9. Pure P2P (Sunucusuz) Mod — STUN Seçimi (2026-10-07, S4 ile güncellendi 2026-10-09)

Sunucu üzerinden yapılan aramalarda STUN/TURN listesi sunucudan gelir ve `HYBRIDP2P_PUBLIC_STUN=0` ile Google tamamen devre dışı bırakılabilir (D5). Sunucusuz mod bir sunucuya bağlanmadığı için bu ayarı göremez; bu yüzden **S4** ile masaüstü bağlantı penceresine ve `serverless.html`'e kendi seçimi eklendi ("Bağlantı yardımcısı (STUN)"):

| Seçenek | Kim IP'nizi görür | Ne zaman bağlanır |
|---|---|---|
| Google + Cloudflare (varsayılan) | Google ve Cloudflare | Çoğu ev/mobil ağ |
| Yalnızca Cloudflare / yalnızca Google | Yalnızca o sağlayıcı | Aynı |
| Özel sunucu (`stun:` / `turn:` + kullanıcı + şifre) | Yalnızca sizin sunucunuz | TURN girilirse en zor NAT'larda da |
| Yalnızca yerel ağ | Hiç kimse (dış istek yok) | Yalnızca aynı ağda ya da açık IP'li cihazlar |

Kurallar `desktop/p2p_core.py` (`ice_servers_for`) ve sayfadaki `P2PCore.iceServersFor` içinde birebir aynı; pytest + Node ile karşılaştırılıyor. Masaüstünde ayar `settings.json`'da (cihaz başına), sayfada yalnızca "Bu cihazda hatırla" açıksa IndexedDB'de saklanır.

**Sınırlar:**
- Seçim iki tarafta bağımsızdır; iki taraf da "yalnızca yerel ağ" seçerse farklı ağlardaki cihazlar bağlanamaz.
- Tarayıcılar yerel ağ adreslerini `.local` (mDNS) adlarıyla gizler. aiortc bunları çözüyor: "yalnızca yerel ağ"da tarayıcı ↔ masaüstü bağlantısı aynı makinede doğrulandı. Gerçek iki cihazlı bir yerel ağda (ve mDNS'i engelleyen ağlarda) henüz denenmedi.
- Özel TURN şifresi ayarlarda düz metin durur (masaüstü `settings.json`, sayfada "hatırla" açıksa IndexedDB).
- Ana web istemcisinin (`index.html`) eski sunucusuz arama kodu hâlâ sabit Google + Cloudflare kullanıyor (`static/js/voip.js`); tarayıcıda sunucusuz kullanım için `serverless.html` önerilir.

---

## 10. Arama Kalitesi ve Masaüstü Arama Medyası (2026-10-09)

### 10.1 — ✅ Düzeltildi: masaüstü aramalarda ses/görüntü hiç gitmiyor ve duyulmuyordu
Otomatik kalite işi sırasında yazılan testler, masaüstü aramalarında eskiden beri duran üç hata buldu (`desktop/voip_tracks.py`, `desktop/call_screen.py`):
- **Ses ve görüntü gönderilmiyordu:** `MicrophoneTrack` ve `CameraTrack` zaman tabanı için `av.Fraction` kullanıyordu; PyAV 16'da (requirements: `av>=16.0.1`) bu yok — ikisi de ilk karede çöküyordu. Artık `fractions.Fraction`.
- **Karşı tarafın sesi duyulmuyordu:** aiortc Opus'u her zaman stereo çözer; `AudioPlayer` bunu mono tampona yazmaya çalışıyor, boyut hatası yutulup sessizlik çalınıyordu. Artık mono'ya çevriliyor; ses kartı iş parçacığıyla güvenli, en fazla 0,5 sn'lik bir tampon kullanılıyor.
- **Görüntü çizilmiyordu:** `Image.src_base64` Flet 0.85'te yok (atama sessizce boşa gidiyordu). Artık data URL. Kendi önizlemeniz de gönderilen akıştan kare "çalmıyor" (gönderilen kare hızı yarıya düşüyordu); gönderilen son kareyi gösteriyor.

Bu düzeltmeler birim testleriyle doğrulandı (gerçek Opus kodlama/çözme dahil). **Gerçek mikrofon/kamerayla masaüstü ↔ masaüstü ya da masaüstü ↔ telefon araması henüz yapılmadı** — ilk gerçek denemede ses gecikmesi/yankısı gözlenmeli (masaüstünde yankı giderme yok).

### 10.2 — Zayıf bağlantıda otomatik kalite
Her 2 sn'de kayıp ve RTT okunur (`desktop/call_quality.py`, `static/js/quality.js`, `serverless.html` içinde aynı kural; testlerle karşılaştırılıyor):
- kayıp > %8 ya da RTT > 400 ms üst üste 2 kez → görüntü bir basamak düşer; kayıp < %2 ve RTT < 250 ms üst üste 5 kez → bir basamak çıkar. Yükseltmeden kısa süre sonra yine düşerse sonraki yükseltme için gereken sayı ikiye katlanır (en fazla 30 ≈ 60 sn).
- Tarayıcı: 720p@30 → 480p@24 → 360p@15 → 180p@10 (çözünürlük, kare hızı ve bit hızı sınırı); ses akışına yüksek ağ önceliği. Masaüstü: 640×480@15 → 480×360@12 → 320×240@10 → 160×120@8.
- Ses hiç kısılmaz. Arama ekranında "Bağlantı zayıf…" etiketi görünür.

**Bilinçli karar:** tarayıcının bant tahmini ("bandwidth" kısıtı / `availableOutgoingBitrate`) kullanılmıyor. Emülatör denemesinde bizim bit hızı sınırımızın tahmini aşağıda tuttuğu, böylece "kısıtlı" sinyalinin kendini beslediği ve ağ düzelince kalitenin hiç geri çıkmadığı görüldü. Tarayıcı bant uyarlamasını zaten kendisi yapıyor; bu katman yalnızca gerçek tıkanıklığa (kayıp, gecikme) tepki veriyor.

**Doğrulama:** Android emülatöründe (Chrome) telefon ↔ masaüstü (aiortc) görüntülü aramada, masaüstü tarafı gelen görüntü paketlerinin %25'ini atarak gerçek RTCP kaybı üretti: telefon ~7 sn'de 480p → 360p → 180p'ye indi, kayıp bitince ~35 sn'de basamak basamak tam kaliteye döndü; normal ağda yanlış alarm olmadı, ses hiç kesilmedi. (Emülatörün `network speed/delay` komutları Wi-Fi trafiğini kısmadığı için kayıp bu yolla üretildi.) Masaüstünün kendi kamerasını küçültmesi birim testleriyle doğrulandı; gerçek ağda denenmedi.

**Sınırlar:** Masaüstü gelen görüntüyü (aiortc) değil yalnızca kendi gönderdiğini ayarlar. Sesli aramalarda düşürülecek görüntü olmadığından yalnızca uyarı gösterilir. Eşikler deneyle seçildi; gerçek mobil ağlarda ayar gerekebilir.

---

## 11. Android Uygulaması (APK) — Durum ve Sınırlar (2026-10-10)

`android/` — `static/serverless.html`'i saran küçük bir uygulama (Java, paket `com.erkin.hybridp2p`, minSdk 29 / Android 10). Sayfa derlemede kopyalanır ve APK'nın içinden `https://appassets.androidplatform.net/serverless.html` adresiyle sunulur (güvenli bağlam: WebCrypto, kamera, mikrofon çalışır). İnternetten hiçbir şey yüklenmez, başka adrese gidilemez. Sayfa, `window.HybridP2PAndroid` köprüsü varsa onu kullanır: dosyayı İndirilenler/HybridP2P'ye kaydetme, paylaş menüsü, pano, QR okuma (ZXing), arama sırasında ekranı açık tutma.

**Emülatörde doğrulananlar** (Pixel 8a, Android, masaüstü tarafı aiortc): kimlik üretimi, imzalı kod takası, mesajlaşma, gelen dosyanın İndirilenler'e kaydı (SHA-256 aynı), görüntülü arama (uygulamanın kamera/mikrofon izin akışıyla), ekranı açık tutma, pano, paylaş menüsü, QR okuyucunun açılması ve vazgeçince sayfaya boş sonuç dönmesi.

**Sınırlar / açık işler:**
- **Debug imzası:** test ve elden kurulum için. Mağaza/F-Droid ya da güncellenebilir dağıtım için kullanıcının kendi yayın anahtarı gerekir (anahtar repoda tutulmaz).
- **QR'ı gerçekten çözme denenmedi:** emülatörün sanal kamerasına QR verilemedi; gerçek telefonda denenmeli. İmzalı görüntülü arama kodları (~4 KB) QR'a sığmaz; sayfa bunu söyler, kopyala/paylaş kullanılır.
- **ZXing (`zxing-android-embedded` 4.3.0) 2021'den beri güncellenmiyor** ve çalışırken `androidx.core`'u kullandığı hâlde POM'unda bildirmiyor; bildirilmeyince tarayıcı ilk açılışta çöküyordu. Bu yüzden `androidx.core:core:1.17.0` açıkça eklendi; APK bu bağımlılıkların yüzünden ~7 MB (yalnızca köprüyle ~0,7 MB idi). Yayın derlemesinde küçültme (R8) açılarak boyut düşürülebilir.
- **Geri tuşu** bağlantıyı kapatmasın diye uygulamayı arka plana alır; Android arka plandaki uygulamayı bir süre sonra durdurabilir (uzun görüşmeler için ön plan hizmeti yok).
- Gerçek telefonda (özellikle Google'sız Android'de) denenmedi.

---

## 12. Güvenlik Düzeltmeleri — K1–K4 (2026-11-13)

`fable.md` incelemesindeki dört kritik bulgu düzeltildi (commit'ler: `b11b4fd`, `d4aa8fb`, `da9a079`, `a420c3d`, `c052d21`, `c05cc8f`). Tam test paketi 321 test ile geçiyor. **Düzeltmelerin hiçbiri masaüstü arayüzünde ya da gerçek bir tarayıcıda elle denenmedi;** doğrulama otomatik testlerle yapıldı (web için Node testleri ve statik kontroller).

### 12.1 — K1: Challenge'ı körlemesine imzalama (`d4aa8fb`)
**Sorun:** İstemci, sunucunun gönderdiği giriş challenge'ını biçimine bakmadan imzalıyordu. Kötü niyetli bir sunucu challenge yerine `alice:bob:<paket>` gibi bir metin gönderip Alice adına geçerli imza alabilirdi.

**Değişen:** Masaüstü (`desktop/ws_client.py`, `is_valid_challenge`) ve web (`static/js/ws.js`, `isValidChallenge`) yalnızca küçük harfli UUIDv4 biçimindeki challenge'ı imzalıyor. Başka bir şey gelirse soket kapatılıyor, uyarı gösteriliyor ve 5 dakika sonra yeniden deneniyor. **Sunucunun challenge biçimi uuid4 olarak kalmak zorunda;** değişirse istemciler bağlanamaz.

**Hâlâ açık:**
- İmza biçimlerinde bağlam öneki yok: birebir mesaj `gönderen:alıcı:paket`, grup mesajı `gönderen:grup_id:paket`. Önek eklemek için eski istemcilerle bir geçiş dönemi gerekir. UUID kuralı bugün çakışmayı engelliyor ama kalıcı çözüm önek.
- Web'de sohbet içi uyarı yalnızca bir sohbet açıkken görünüyor; durum metni her zaman görünüyor.

### 12.2 — K2: Grup anahtarı dağıtımı (`c052d21`, `c05cc8f`)
**Sorun:** `group_key_dist` paketi imzasızdı; istemci gönderenin kim olduğuna bakmadan anahtarı kaydediyordu, sunucu da üyelik kontrolü yapmadan iletiyordu. Sunucu ya da grup kimliğini bilen herhangi bir kullanıcı grubun anahtarını değiştirebilirdi.

**Değişen:**
- Paket `gkd:v1:{gönderen}:{alıcı}:{grup_id}:{şifreli_paket}` üzerinden imzalanıyor.
- Sunucu yalnızca gönderen ve alıcı ikisi de grubun üyesiyse iletiyor. WebSocket ve REST yedek yolu aynı `relay_group_key_dist` işlevini kullanıyor.
- Alıcı tarafında (masaüstü ve web): geçersiz imza her zaman reddedilir; bir grup için gelen ilk anahtar imzasız olsa da kabul edilir (eski istemciler için); mevcut anahtarın değiştirilmesi geçerli imza ister.
- Kabul edilen değişim sohbete "🔑 … grup anahtarını yeniledi" sistem mesajı yazar; reddedilen değişim uyarı yazar ve eski anahtar korunur.
- Web artık sistem mesajlarını kalıcı yazıyor (`system: true`).

**Geriye dönük uyumluluk:**
- Eski bir istemcinin gönderdiği imzasız anahtar yenilemesi (ör. üye çıkarılınca) artık yeni istemcilerde görünür bir uyarıyla reddediliyor; gönderen güncelleyene kadar bu böyle kalır. İlk anahtar (grup kurulumu) imzasız da kabul edildiği için yeni gruplar etkilenmez.
- Yeni bir istemci **eski bir sunucuya** bağlıysa, eski sunucu imza alanını düşürdüğü için yenilemeler orada da reddedilir. Sunucu da güncellenmeli.

**Hâlâ açık / karar bekleyen:**
- Her üye anahtarı yenileyebiliyor ve her üye gruba kişi ekleyebiliyor; "yalnızca kurucu" kuralı yok. Testlerde de bu davranış korunuyor; açık ürün kararı.
- ✅ Çözüldü (2026-12-14, §15): tekrar oynatma. `gkd:v2` imzası anahtarın sürüm damgasını (`key_ts`) içeriyor; alıcı yalnızca daha yeni damgalı anahtarı kabul ediyor.
- Alıcılar kendi üye listesini tutmuyor; gruptan çıkarılmış birinin (çıkarılmadan önce ürettiği) daha yeni damgalı geçerli paketini dürüst olmayan bir sunucu geçirebilir.

### 12.3 — K3: Gelen dosya adı ile klasör dışına yazma (`b11b4fd`)
**Sorun:** Masaüstü, gelen dosyayı `Downloads/<original_name>` olarak, adı temizlemeden yazıyordu. Üst klasöre çıkan bir ad dosyayı klasörün dışına yazdırabilir, aynı adlı dosyanın üzerine de sessizce yazılırdı.

**Değişen:** `desktop/bubbles.py` içindeki `save_received_file`, `p2p_files.safe_filename` ve `unique_path` kullanıyor; dosyalar `Downloads/HybridP2P` altına yazılıyor, çakışmada yeni ad veriliyor.

**Durum (2026-12-14):**
- ✅ Tek görünümlük dosya penceresi doğru klasörü (`Downloads/HybridP2P`) gösteriyor.
- ✅ Dosya mesajları `file:v1:` önekiyle imzalanıyor (`12217a8`); alıcı imzayı doğruluyor.

### 12.4 — K4: Web istemcisinde XSS (`da9a079`, `a420c3d`)
**Sorun:** Gelen kutusu önizlemesi, arama sonuçları ve resim dosyası uzantısı kaçışlanmadan HTML'e basılıyordu; ayrıca kullanıcı adları satır içi `onclick` metinlerine yazılıyordu.

**Değişen:** `static/js/ui.js`'te önizleme, partner ve gönderen adı kaçışlanıyor; resim türü sabit listeden seçiliyor (`static/js/safe.js` içindeki `imageMime`); `appendSystemMessage` `textContent` kullanıyor; kullanıcı adı alan beş satır içi `onclick` `jsArg()` ile sarıldı; CSP'de `connect-src` `'self' ws: wss:` ile sınırlandı.

**Durum (2026-12-14):**
- ✅ `script-src`'den `'unsafe-inline'` kaldırıldı (§15): mesaj balonu düğmeleri `data-*` + olay devri kullanıyor, tema betiği `static/js/theme-boot.js` dosyasında.
- Gerçek tarayıcıda hâlâ denenmedi; yalnızca Node testleri ve statik kontroller var.

---

## 13. UI/UX Modernizasyonu, Mod Geçişi & Bug Düzeltmeleri — M1, M4, S2 (2026-11-22)

### 13.1 — ✅ Düzeltildi (`M1`, `M4`, `S2`)
- **M1 (`message_store.py`):** `get_messages(..., limit=200)` artık en eski 200 yerine en **yeni** `limit` mesajı (`ORDER BY timestamp DESC, id DESC LIMIT ?`) alıp kronolojik sırayla döndürür.
- **M4 (`message_store.py`):** `save_contact` artık `INSERT OR REPLACE` yerine `ON CONFLICT(username) DO UPDATE` kullanır; mevcut kişi güncellenirken `signs_messages`, `avatar` ve `avatar_sent_hash` korunur.
- **S2 (`server/websocket_manager.py`):** Bir kullanıcı VoIP araması sırasında bağlantıyı kaybettiğinde `disconnect()` artık `end_call(call_id)` ile her iki tarafı da `active_calls`'tan temizler ve karşı tarafa `call_end` (`reason: "peer_disconnected"`) bildirir. Üçü de `tests/test_bugfixes.py` içinde regresyon testleriyle doğrulandı.

### 13.2 — Signal-Tarzı Arayüz, Basitleştirilmiş Mod Geçişi ve EN/TR Lokalizasyon
- **Masaüstü (`desktop/theme.py`, `client.py`, `desktop/*.py`):** Kobalt/İndigo mavi (`#3b82f6` / `#2563eb`) + arduvaz koyu/açık tema paleti, ARB tarzı `en` (varsayılan) + `tr` sözlük desteği, giriş ekranında `[ Sunuculu Mod | Doğrudan P2P ]` seçicisi ve daraltılabilir gelişmiş bağlantı/anahtar ayarları, doğal genişlikli mesaj baloncukları (`_bubble_width`), adım adım P2P bağlantı sihirbazı ve sohbet başlığında parmak izi doğrulama diyaloğu eklendi.
- **Web (`static/index.html`, `static/css/styles.css`, `static/js/`):** Mobil responsive görünüm (`@media (max-width: 768px)`, `.mobile-chat-open` + `#mobile-back-btn`), sadeleştirilmiş sol üst bar + `#settings-modal`, girişte mod seçici ve SVG ikonlar eklendi.
- **Mobil / Sunucusuz (`static/serverless.html`):** Alt/üst sekmeli mobil gezinme (`Connect` | `Contacts` | `Identity`), daraltılabilir ham SDP kod kutuları, SVG arama kontrolleri ve anlık `EN / TR` dil geçişi eklendi; tüm `test_serverless_html.py` ve `test_android.py` güvenlik/protokol sözleşmeleri korundu.

---

## 14. Kişi doğrulama, sıkı mod, adım akışı ve yükleyici (2026-11-23)

Commit'ler: `257de96`, `b10dc87` (P1), `7dddc5c`, `a53bdd8` (L1), `57b964c` (P3), `24f2d67` (L2), `4d6e73c`, `425943e` (P2).

### 14.1 — Ne eklendi
- **Güvenlik kodu:** `desktop/p2p_core.safety_number` ve sayfadaki `P2PCore.safetyNumber` ("hybridp2p-sn:v1"): kullanıcı adı + SPKI DER üzerinden SHA-256, kişi başına 2×5 hane, kullanıcı adına göre sıralı → 4×5 hane. Yalnızca yerelde hesaplanır; protokol değişmedi. Masaüstü ve sayfa aynı çıktıyı üretir (testle karşılaştırılır).
- **Doğrulama durumu:** `message_store` kişi satırında `verified` / `verified_fp` / `verified_at`. Anahtar (parmak izi) değişirse doğrulama sıfırlanır.
- **Sıkı mod:** masaüstünde `settings_store` anahtarı `p2p_strict`, sayfada ayar anahtarı. `strict_blocks` kuralı: sıkı mod AÇIK ve kişi doğrulanmamışsa dosya gönderme yok, gelen dosya teklifleri otomatik reddedilir, görüntülü arama yok. Yazı ve sesli arama serbest (sayı sesli okunarak doğrulanır). Kural masaüstü ve sayfada birebir aynı.
- **Adım akışı:** masaüstü P2P sihirbazı ve `serverless.html` kodu üret, gönder, yanıtı bekle, yapıştır/bağlan adımlarıyla ilerler; aramada güvenlik kodu gösterilir.
- **Yükleyici:** masaüstünde `desktop/brand_loader.py` (`ChainLoader`, `BusyOverlay`); sayfada ve web istemcisinde SVG + CSS (`prefers-reduced-motion` desteği).
- **Hızlı ilk kare:** `client.py` ince giriş noktası; `MessengerApp` `desktop/app.py`'de, ağır içe aktarımlar `prefetch()` ile pencere açılırken arka planda yüklenir.
- **Marka varlıkları:** `assets/brand/make_icons.py`, kobalt renk dönüşümü; `python assets/brand/make_icons.py all splash`.

### 14.2 — Neyi korur, neyi korumaz
- **Korur:** kod taşıyan kanaldaki (sohbet uygulaması, e-posta, herkese açık QR) ilk temasta ortadaki adam (MITM) anahtar değişimini, YALNIZCA kullanıcılar sayıyı gerçekten karşılaştırırsa.
- **Korumaz / eksik:**
  - Doğrulama isteğe bağlıdır; hiçbir şey kullanıcıyı karşılaştırmaya zorlamaz (sıkı mod yalnızca dosya ve görüntüyü kısıtlar).
  - Doğrulama cihaz başınadır; başka cihaza taşınmaz.
  - Sunuculu mod kişileri bu mekanizmayı henüz kullanmıyor.
  - QR ile yüz yüze doğrulama yok.

### 14.3 — Doğrulanmamış / bilinen sınırlar
- Yavaş bağlantı ipucu (20 sn) testlerde hiç tetiklenmedi.
- Aramada görüntülü reddi ve gelen dosya tekliflerinin otomatik reddi masaüstünde yalnızca birim testleriyle kapsanıyor; gerçek pencerede denenmedi.
- Açık tema kısmen kontrol edildi.
- Gerçek telefonda test yapılmadı.
- RSA anahtar üretimi sırasında (GIL) yükleyici animasyonu yaklaşık 0,3-1 sn donuyor.
- Masaüstü giriş ekranındaki "sunucuya ulaşılamadı" hatası (`fix` commit'i) yalnızca birim testleriyle doğrulandı; pencerede görsel kontrol yapılamadı.

---

## 15. Sağlamlaştırma: sunucu sınırları, tekrar oynatma, CSP (2026-12-14)

Kaynak: `fable.md` bulguları. Dal `fix/review-hardening`.

### 15.1 — Ne değişti
- **Çevrimdışı kuyruk (S4):** Tüm yazmalar `server/offline_queue.py` üzerinden. Kayıtlı olmayan alıcıya kuyruk açılmaz; alıcı ve gönderen başına kayıt sınırı var; kayıtlar ve indirilmeyen dosyalar süre sonunda silinir (saatlik temizlik). Gönderen başına bekleyen dosya boyutu sınırı. Ayarlar README "Queue, Rate and Retention Limits".
- **Yeni ret durumları:** `delivery_ack.status` artık `rejected_unknown_recipient` ve `rejected_queue_full` olabilir (REST: 404 / 429). Eski istemciler bilinmeyen durumu yalnızca yok sayar; masaüstü ve web uyarı gösterir.
- **S3:** `fetch_messages` yalnızca okuduğu satırları siler.
- **S5:** İmzalı REST isteği, 5 dakikalık pencere içinde ikinci kez kabul edilmez (sunucu belleğinde imza özeti kaydı; sunucu yeniden başlarsa kayıt sıfırlanır).
- **WebSocket hız sınırı:** bağlantı başına token bucket; aşınca `error` / `rate_limited`, bağlantı açık kalır.
- **S8:** SQLite WAL + `busy_timeout`.
- **M2:** `group_` ile başlayan kullanıcı adı kaydedilemez; grup kimliği `group_` ile başlamalı; grup oluştururken kayıtlı olmayan üye reddedilir.
- **Grup anahtarı tekrar oynatma (§12.2):** `gkd:v2:{gönderen}:{alıcı}:{grup}:{key_ts}:{paket}`. Alıcı damgayı saklar; yalnızca geçerli imzalı ve daha yeni damgalı anahtarı kabul eder, damgalı anahtardan v1'e düşürmeyi reddeder. Yerelde üretilen anahtar `max(şimdi, önceki + 1)` ile damgalanır. Damgasız (eski istemci) paketler eski kurallarla işlenir.
- **Web CSP:** `script-src 'self'`, `object-src 'none'`, `base-uri 'self'`.
- **Masaüstü:** sohbet sırası yerel kayıt sırasıyla (M5); kart içe aktarma kayıtlı anahtarı ezmez (M3); sessiz `except: pass` blokları `desktop/log_util.py` ile günlüğe yazar (M6, seviye `HYBRIDP2P_LOG`).

### 15.2 — Bilerek açık bırakılanlar
- **Masaüstü özel anahtarı diskte şifresiz.** Masaüstü PEM'i web istemcisine aktarılabiliyor; WebCrypto `importKey("pkcs8")` şifreli PKCS#8'i açamadığı için şifreleme ertelendi. Yayından önce, web tarafında parolayı JS'te çözen bir içe aktarma ile birlikte yapılmalı.
- **Yarım kalan özellikler:** DHT buluşması, kısa yeniden bağlanma kodu, sunuculu mod kişileri için güvenlik kodu, QR ile yüz yüze doğrulama, forward secrecy, çoklu cihaz, işletim sistemi bildirimleri, yedekleme, Android yayın anahtarı/R8, ön plan hizmeti.
- **Grup yetkisi:** her üye ekleyebiliyor ve yenileyebiliyor (§12.2); istemciler üye listesi tutmuyor.
- **`serverless.html`** tek dosyalık çevrimdışı sayfa olduğu için satır içi betik kullanmaya devam ediyor (`connect-src 'none'`).
- Sohbet listesinin sıralaması hâlâ son mesajın zaman damgasına göre (M5 yalnızca sohbet içi sırayı düzeltti).

### 15.3 — Doğrulanmamış
- Web CSP değişikliği gerçek tarayıcıda denenmedi (bulut ortamında tarayıcı kurulamadı); statik testler satır içi betik ve olay özniteliği kalmadığını denetliyor.
- Hız ve kuyruk sınırlarının varsayılanları gerçek kullanımla ayarlanmadı.

