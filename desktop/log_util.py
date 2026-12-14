"""Masaüstü istemcinin ortak günlükçüsü (M6).

Eskiden ağ/dosya hataları `except: pass` ile sessizce yutuluyordu; KNOWN_ISSUES
§10'daki arama medyası hataları bu yüzden aylarca görünmedi. Artık bu yerler
`log` ile yazar. Seviye HYBRIDP2P_LOG ortam değişkeniyle seçilir (varsayılan
WARNING; ayrıntı için HYBRIDP2P_LOG=DEBUG).

Arayüz güncellemesi (`page.update()`) ve kapanırken yapılan temizlik gibi
hatası beklenen ve zararsız yerler bilerek sessiz bırakıldı.
"""

import logging
import os

log = logging.getLogger("hybridp2p")

if not log.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(logging.Formatter("[%(levelname)s] %(name)s: %(message)s"))
    log.addHandler(_h)
    _level = os.environ.get("HYBRIDP2P_LOG", "WARNING").upper()
    log.setLevel(_level if isinstance(logging.getLevelName(_level), int) else "WARNING")
    log.propagate = False
