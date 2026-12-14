// Service worker del portal (/login). Solo guarda la "cáscara" de la página para que abra rápido
// y sin internet muestre el aviso de conexión. NUNCA guarda /api/*: saldos, cobros y pagos
// siempre se piden en vivo al servidor.
const CACHE = "cuadra-portal-v34";
// v34: confeti al cobrar, botones que se hunden con resorte y recibo del cliente que se despliega.
// v33: «Lo que Cuadra revisó» al confirmar, «¡Pagado!» con resorte y la lista de quién te debe se reacomoda deslizándose.
// v32: la cifra de «Te deben» cuenta al entrar un pago, pasos con dirección y palomita que se dibuja.
// v31: barra de abajo de vidrio claro que se esconde al bajar y vuelve al subir.
// v30: recorrido guiado y tanda en el Inicio de la tienda de prueba.
// v29: sin el botón «Letra grande» (la letra ya es grande para todos).
// v28: identidad 3.0 «Cobalto y girasol» (Figtree, barra de abajo con palabras, «¡Pagado!» a pantalla completa).
// v26: tienda de ejemplo, «¡Pagado!» a pantalla completa, Inicio vivo y caja «Escríbelo».
// v25: pantalla de cobro con QR para el cliente (monto grande, cuenta regresiva y aviso de pagado).
// v24: Inicio nuevo (tarjeta «Te deben» con lo que entró hoy, acciones grandes y quién te debe).
// v23: identidad 2.0 (papel cuadriculado, Bricolage Grotesque en títulos, paleta ajustada y logo con los tonos nuevos).
// v22: «Ya me pagó en efectivo» al cobrarle a un cliente.
// v21: «Ya intentamos mandarte varios códigos» (el tope cuenta también los envíos rechazados).
// v20: el campo del código cabe en el celular; tras un rechazo de WhatsApp el respaldo conserva el motivo.
// v19: verificar el celular con el código que manda Cuadra por WhatsApp (y respaldo si no llega).
// v18: anillo de foco blanco en la casita (se ve sobre la banda verde con teclado).
// v17: en la entrada, una casita arriba a la izquierda lleva a la página principal (en lugar de "Cuadra").
// v16: correcciones de la revisión (pagar como cliente, NIP pegado, historial, celular con +52).
// v15: agregar cliente, campo de NIP real, encabezados de respuesta claros y textos sin "simulado".
// v14: revisión de la entrada (accesibilidad, enlaces directos ?entrar y ?registro, títulos).
// v13: entrada en dos paneles en laptop y sin textos de demo.
// v12: textos de aprobación en lugar de "huella".
// v11: el botón de aprobación dice solo "Aprobar".
// v10: el encabezado dice solo "Cuadra" (sin el nombre de la tienda).
// v9: slogan nuevo en la bienvenida.
// v8: botón de letra grande solo con ícono; "Salir de mi cuenta" lleva a la bienvenida.
// v7: sin la leyenda de proyecto independiente en la entrada.
// v6: la bienvenida no repite el logo en el encabezado.
// v5: contorno blanco más marcado en el logo.
// v4: logo nuevo (libreta con broche) e íconos.
// v3: aviso de conexión compartido (/assets/red.js).
// v2: diseño nuevo. La hoja de estilos, las tipografías y los íconos también van en la cáscara.
const SHELL = [
  "/login", "/logo.svg", "/manifest.webmanifest", "/icons/icon-192.png", "/icons/icon-512.png",
  "/assets/cuadra.css", "/assets/icons.svg", "/assets/red.js", "/assets/motion.js",
  "/assets/fonts/figtree-latin-wght-normal.woff2",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  const isPortal = url.pathname === "/login" || url.pathname === "/portal";
  if (!isPortal && !SHELL.includes(url.pathname) && !url.pathname.startsWith("/icons/")) return; // lo demás, directo a la red

  // Red primero (así siempre llega la versión nueva); si no hay internet, lo guardado.
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(isPortal ? "/login" : req, copy));
        }
        return res;
      })
      .catch(() => caches.match(isPortal ? "/login" : req).then((r) => r || Response.error())),
  );
});
