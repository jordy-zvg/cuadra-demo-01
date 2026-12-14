// Movimiento compartido del portal y de la página de cobro (dic-2026): confeti breve y monto que cuenta
// hasta su cifra. Todo respeta «reducir movimiento» del teléfono: si está activo, no se anima nada y el
// monto aparece directo. Nada de esto decide dinero: solo dibuja lo que ya dijo el servidor.
(() => {
  const quieto = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

  /**
   * Confeti de ~1.3 s desde un punto de la pantalla (por omisión, arriba al centro). Un canvas encima de
   * todo, sin recibir toques, que se borra solo al terminar.
   */
  function confeti({ x = 0.5, y = 0.22, n = 70, colores = ["#FFC93C", "#FFFFFF", "#1A3FD6", "#7BE0A6"] } = {}) {
    if (quieto()) return;
    const c = document.createElement("canvas");
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = window.innerWidth, H = window.innerHeight;
    c.width = W * dpr; c.height = H * dpr;
    c.setAttribute("aria-hidden", "true");
    c.style.cssText = `position:fixed;inset:0;width:${W}px;height:${H}px;pointer-events:none;z-index:2000`;
    document.body.appendChild(c);
    const g = c.getContext("2d");
    g.scale(dpr, dpr);
    const ox = W * x, oy = H * y;
    const ps = Array.from({ length: n }, () => {
      const a = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.95;
      const v = 6 + Math.random() * 7;
      return {
        x: ox, y: oy, vx: Math.cos(a) * v, vy: Math.sin(a) * v,
        r: Math.random() * Math.PI, vr: (Math.random() - 0.5) * 0.35,
        w: 6 + Math.random() * 6, h: 3 + Math.random() * 4,
        col: colores[(Math.random() * colores.length) | 0],
      };
    });
    const t0 = performance.now(), dura = 1300;
    const paso = (t) => {
      const k = (t - t0) / dura;
      g.clearRect(0, 0, W, H);
      if (k >= 1) { c.remove(); return; }
      for (const p of ps) {
        p.vx *= 0.985; p.vy = p.vy * 0.985 + 0.32; // aire y gravedad
        p.x += p.vx; p.y += p.vy; p.r += p.vr;
        g.save();
        g.globalAlpha = k < 0.7 ? 1 : 1 - (k - 0.7) / 0.3;
        g.translate(p.x, p.y); g.rotate(p.r);
        g.fillStyle = p.col;
        g.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.r * 2)) + 1);
        g.restore();
      }
      requestAnimationFrame(paso);
    };
    requestAnimationFrame(paso);
  }

  /**
   * Cuenta de 0 a `cents` en el elemento, con la cifra en pesos de `formato`. Empieza rápido y frena al
   * final. Siempre termina en el valor exacto; los lectores de pantalla leen el texto final.
   */
  function contar(el, cents, formato, dura = 750) {
    if (!el) return;
    const fin = Number(cents);
    if (quieto() || !Number.isFinite(fin) || fin <= 0) { el.textContent = formato(String(cents)); return; }
    const t0 = performance.now();
    const paso = (t) => {
      const k = Math.min(1, (t - t0) / dura);
      const e = 1 - Math.pow(1 - k, 3);
      el.textContent = formato(String(k < 1 ? Math.round(fin * e) : cents));
      if (k < 1) requestAnimationFrame(paso);
    };
    requestAnimationFrame(paso);
  }

  window.cuadraMotion = { confeti, contar, quieto };
})();
