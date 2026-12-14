// Tema, sayfa çizilmeden önce uygulanır (açık/koyu geçiş titremesi olmasın).
// CSP 'unsafe-inline' olmadan çalışsın diye index.html'deki satır içi betikten taşındı.
try {
    var p = JSON.parse(localStorage.getItem("hybridp2p_prefs") || "{}");
    document.documentElement.dataset.theme = p.theme === "light" ? "light" : "dark";
} catch (e) { document.documentElement.dataset.theme = "dark"; }
