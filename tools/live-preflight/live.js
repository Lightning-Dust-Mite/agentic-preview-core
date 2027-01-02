const K = "pf-live-ws-v1",
  $ = (id) => document.getElementById(id);
let log = [];
try {
  log = JSON.parse(localStorage.getItem(K) || "[]");
} catch {}
const add = (e, x) => {
  log.push({ t: new Date().toISOString(), e, x });
  log = log.slice(-200);
  localStorage.setItem(K, JSON.stringify(log));
  try {
    fetch("/rep", {
      method: "POST",
      body: JSON.stringify({ e, x }),
      keepalive: true,
      cache: "no-store",
    }).catch(() => {});
  } catch {}
  $("log").textContent = log
    .slice(-12)
    .map(
      (l) =>
        l.t.slice(11, 23) + " " + l.e + (l.x !== undefined ? " " + l.x : ""),
    )
    .join("\n");
};
let ws,
  timer,
  paused = false,
  back = 500,
  ver = -1,
  opened = 0,
  last = 0,
  hbms = 0;
const status = (m, ok) => {
  $("s").textContent = m;
  $("s").className = ok ? "ok" : "bad";
};
async function probe() {
  // after a drop: redirect to login => access revoked/expired; fetch error => offline/origin down
  try {
    const r = await fetch("/state?cb=" + Date.now(), {
      redirect: "manual",
      cache: "no-store",
    });
    if (
      r.type === "opaqueredirect" ||
      r.status === 0 ||
      r.status === 302 ||
      r.status === 401 ||
      r.status === 403 ||
      r.status === 404 ||
      r.status === 410
    ) {
      add("denied", "access-invalid-or-stopped");
      status("存取已失效（被撤銷或到期）— 不再重試", false);
      $("c").textContent = "DENIED";
      return "denied";
    }
    return "alive";
  } catch (e) {
    add("offline");
    return "offline";
  }
}
function connect() {
  if (paused) return;
  clearTimeout(timer);
  if (ws && ws.readyState <= 1) {
    add("dup-skip");
    return;
  }
  const w = (ws = new WebSocket(
    (location.protocol === "https:" ? "wss://" : "ws://") +
      location.host +
      "/ws",
  ));
  w.onopen = () => {
    if (w !== ws) return;
    last = Date.now();
    opened++;
    back = 500;
    add("open", opened);
    status("已連線", true);
    $("c").textContent = "connected";
  };
  w.onmessage = (e) => {
    if (w !== ws) return;
    last = Date.now();
    const j = JSON.parse(e.data);
    if (j.type === "hb") hbms = j.ms;
    if (j.type === "state") {
      if (j.version < ver) add("regress", j.version);
      ver = Math.max(ver, j.version);
      $("v").textContent = j.version;
      $("t").textContent = j.text;
      add("v" + j.version, j.text);
    }
  };
  const closed = async (code) => {
    if (w !== ws) return;
    add("close", code);
    if (paused) return;
    status("已斷線，重連中…", false);
    $("c").textContent = "reconnecting";
    const r = await probe();
    if (r === "denied" || w !== ws) return;
    clearTimeout(timer);
    timer = setTimeout(connect, back);
    back = Math.min(back * 2, 8000);
  };
  w.onclose = (e) => closed(e.code);
  w.closed = closed;
  w.onerror = () => {};
}
$("p").onclick = () => {
  paused = !paused;
  $("p").textContent = paused ? "繼續" : "暫停";
  if (paused) {
    try {
      ws.close();
    } catch {}
  } else connect();
};
$("cp").onclick = async () => {
  const s = JSON.stringify(log);
  try {
    await navigator.clipboard.writeText(s);
    $("cp").textContent = "已複製";
  } catch {
    $("log").textContent = s;
  }
};
window.addEventListener("online", () => {
  add("net-online");
  if (!paused && (!ws || ws.readyState > 1)) connect();
});
window.addEventListener("offline", () => add("net-offline"));
setInterval(() => {
  if (ws && ws.readyState === 1 && hbms && Date.now() - last > hbms * 3) {
    const w = ws;
    add("stale");
    try {
      w.close();
    } catch {}
    if (w.closed) w.closed(4000);
  }
}, 1000); // half-open socket (silent network drop): no frame for 3 heartbeats => treat as dead and reconnect
const wake = () => {
  if (!document.hidden && !paused && (!ws || ws.readyState > 1)) connect();
}; // iOS backgrounding: resume reconnects without waiting for a retry timer
document.addEventListener("visibilitychange", wake);
window.addEventListener("pageshow", wake);
add("load");
connect();
