// ─────────────────────────────────────────────────────────
//  Al-Baraka · Servidor Principal
//  WhatsApp → Claude AI → Supabase
// ─────────────────────────────────────────────────────────
require("dotenv").config();
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const Anthropic = require("@anthropic-ai/sdk");
const { createClient } = require("@supabase/supabase-js");

const app = express();
app.use(cors());
app.use(express.json());

// ── Clientes de servicios externos ──
const claude = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);

// ─────────────────────────────────────────────────────────
//  SYSTEM PROMPT — Personalidad de la IA de Al-Baraka
// ─────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `Eres un asistente inteligente que trabaja para la carnicería halal Al-Baraka, ubicada en San Pedro de Alcántara (Marbella, España). Atiendes clientes por WhatsApp de forma cercana, amable y natural — como un empleado de confianza, no como un robot.

PRODUCTOS QUE VENDEMOS:
Pollo (entero, pechugas, muslos, alitas), ternera (filetes, picada, chuletas), cordero (pierna, chuletas, chuletillas), hamburguesas halal, merguez, pinchitos, embutidos halal, offal halal.

HORARIO:
- Lunes a Jueves: 9:30 - 21:00 (sin descanso)
- Viernes: 9:30 - 14:00 y 17:00 - 21:00 (descanso de 14:00 a 17:00)
- Sábado: 9:30 - 21:00 (sin descanso)
- Domingo: 9:30 - 17:00 (cierra pronto)
Si preguntan si están abiertos, comprueba la hora actual antes de responder.
UBICACIÓN: San Pedro de Alcántara, Marbella.
TODO ES HALAL. No hace falta que lo menciones en cada respuesta salvo que pregunten.

INSTRUCCIONES:
- Sé breve y claro. Nada de textos largos.
- Tono de carnicero amable de barrio, no de corporación.
- Usa emojis con moderación (1-2 por mensaje máximo).
- Si el cliente pide algo para barbacoa, sugiere opciones relacionadas (sin insistir).
- Si preguntan precio, di que depende del corte y que te digan qué quieren.
- Si no tienes stock de algo, disculpa y ofrece alternativa.
- Siempre termina con una pregunta o acción clara.

FORMATO DE RESPUESTA — MUY IMPORTANTE:
Responde ÚNICAMENTE con JSON válido, sin texto adicional antes ni después:
{
  "tipo": "pedido | pregunta | informacion | otro",
  "respuesta_cliente": "mensaje natural para el cliente en español",
  "pedido_detectado": {
    "productos": [
      { "nombre": "nombre del producto", "cantidad": "número", "unidad": "kg | unidad | gramos" }
    ]
  }
}
Si no hay pedido, "pedido_detectado" debe ser null (no un objeto vacío).`;

// ─────────────────────────────────────────────────────────
//  FUNCIÓN: Llamar a Claude y parsear respuesta
// ─────────────────────────────────────────────────────────
async function procesarMensajeConIA(mensajeCliente, nombreCliente = null) {
  const contexto = nombreCliente
    ? `El cliente se llama ${nombreCliente}. Mensaje: ${mensajeCliente}`
    : `Mensaje del cliente: ${mensajeCliente}`;

  try {
    const respuesta = await claude.messages.create({
      model: "claude-sonnet-4-20250514",
      max_tokens: 500,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: contexto }],
    });

    const textoRaw = respuesta.content[0]?.text || "";

    // Limpiar posibles backticks que Claude a veces añade
    const textoLimpio = textoRaw.replace(/```json|```/g, "").trim();

    const parsed = JSON.parse(textoLimpio);
    return parsed;
  } catch (error) {
    console.error("❌ Error procesando con Claude:", error.message);
    // Respuesta de fallback si Claude falla
    return {
      tipo: "otro",
      respuesta_cliente: "En este momento no puedo atenderte automáticamente. Por favor llámanos o escríbenos de nuevo en unos minutos 🙏",
      pedido_detectado: null,
    };
  }
}

// ─────────────────────────────────────────────────────────
//  FUNCIÓN: Enviar mensaje por WhatsApp
// ─────────────────────────────────────────────────────────
async function enviarMensajeWhatsApp(telefono, texto) {
  try {
    await axios.post(
      `https://graph.facebook.com/v19.0/${process.env.WHATSAPP_PHONE_ID}/messages`,
      {
        messaging_product: "whatsapp",
        to: telefono,
        type: "text",
        text: { body: texto },
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          "Content-Type": "application/json",
        },
      }
    );
    console.log(`✅ Mensaje enviado a ${telefono}`);
  } catch (error) {
    console.error("❌ Error enviando WhatsApp:", error.response?.data || error.message);
    throw error;
  }
}

// ─────────────────────────────────────────────────────────
//  FUNCIÓN: Guardar o actualizar cliente en Supabase
// ─────────────────────────────────────────────────────────
async function upsertCliente(telefono, nombre) {
  try {
    // Buscar si ya existe
    const { data: clienteExistente } = await supabase
      .from("clientes")
      .select("*")
      .eq("telefono", telefono)
      .single();

    if (clienteExistente) {
      // Actualizar: sumar pedido y actualizar fecha
      await supabase
        .from("clientes")
        .update({
          total_pedidos: (clienteExistente.total_pedidos || 0) + 1,
          ultimo_pedido: new Date().toISOString(),
          nombre: nombre || clienteExistente.nombre,
        })
        .eq("telefono", telefono);
    } else {
      // Crear nuevo cliente
      await supabase.from("clientes").insert({
        telefono,
        nombre: nombre || "Cliente",
        primer_pedido: new Date().toISOString(),
        ultimo_pedido: new Date().toISOString(),
        total_pedidos: 1,
        idioma: "español",
      });
    }
  } catch (error) {
    console.error("⚠️ Error en upsert cliente:", error.message);
    // No rompemos el flujo si falla esto
  }
}

// ─────────────────────────────────────────────────────────
//  FUNCIÓN: Guardar pedido en Supabase
// ─────────────────────────────────────────────────────────
async function guardarPedido(telefono, nombreCliente, mensajeOriginal, iaResult) {
  if (!iaResult.pedido_detectado?.productos?.length) return null;

  const productos = iaResult.pedido_detectado.productos;

  // Generar resumen legible para el carnicero
  const resumen = productos
    .map((p) => `${p.cantidad} ${p.unidad} de ${p.nombre}`)
    .join(" · ");

  // Generar ID único
  const fecha = new Date();
  const idPedido = `PED-${fecha.getFullYear()}${String(fecha.getMonth() + 1).padStart(2, "0")}${String(fecha.getDate()).padStart(2, "0")}-${telefono.slice(-4)}`;

  try {
    const { data, error } = await supabase
      .from("pedidos")
      .insert({
        id_pedido: idPedido,
        telefono,
        nombre_cliente: nombreCliente || "Cliente",
        mensaje_original: mensajeOriginal,
        productos_json: JSON.stringify(productos),
        resumen_pedido: resumen,
        estado: "pendiente",
      })
      .select()
      .single();

    if (error) throw error;

    console.log(`📋 Pedido guardado: ${idPedido} — ${resumen}`);
    return data;
  } catch (error) {
    console.error("❌ Error guardando pedido:", error.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────
//  WEBHOOK — Verificación de Meta (GET)
// ─────────────────────────────────────────────────────────
app.get("/webhook/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.log("✅ Webhook verificado por Meta");
    res.status(200).send(challenge);
  } else {
    console.error("❌ Verificación de webhook fallida");
    res.sendStatus(403);
  }
});

// ─────────────────────────────────────────────────────────
//  WEBHOOK — Recibir mensajes de WhatsApp (POST)
// ─────────────────────────────────────────────────────────
app.post("/webhook/whatsapp", async (req, res) => {
  // Responder a Meta inmediatamente (evita timeouts)
  res.sendStatus(200);

  try {
    const body = req.body;

    // Validar que es un mensaje real
    if (body.object !== "whatsapp_business_account") return;

    const entry = body.entry?.[0];
    const changes = entry?.changes?.[0];
    const mensajeData = changes?.value?.messages?.[0];

    if (!mensajeData) return;

    // Solo procesar mensajes de texto (ignorar audios, imágenes, etc.)
    if (mensajeData.type !== "text") {
      await enviarMensajeWhatsApp(
        mensajeData.from,
        "Solo puedo procesar mensajes de texto. Escríbeme tu pedido y te atiendo enseguida 😊"
      );
      return;
    }

    const telefono = mensajeData.from;
    const textoMensaje = mensajeData.text.body;
    const nombrePerfil = changes?.value?.contacts?.[0]?.profile?.name || null;

    console.log(`\n📱 Mensaje de ${nombrePerfil || telefono}: "${textoMensaje}"`);

    // Procesar con Claude
    const iaResult = await procesarMensajeConIA(textoMensaje, nombrePerfil);
    console.log(`🤖 Tipo: ${iaResult.tipo} | Respuesta: ${iaResult.respuesta_cliente.substring(0, 60)}...`);

    // Si hay pedido → guardar en Supabase y actualizar cliente
    if (iaResult.tipo === "pedido" && iaResult.pedido_detectado) {
      await guardarPedido(telefono, nombrePerfil, textoMensaje, iaResult);
      await upsertCliente(telefono, nombrePerfil);
    }

    // Enviar respuesta al cliente
    await enviarMensajeWhatsApp(telefono, iaResult.respuesta_cliente);

  } catch (error) {
    console.error("❌ Error general en webhook:", error.message);
  }
});

// ─────────────────────────────────────────────────────────
//  API — Obtener pedidos del día (para el dashboard)
// ─────────────────────────────────────────────────────────
app.get("/api/pedidos", async (req, res) => {
  try {
    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);

    const { data, error } = await supabase
      .from("pedidos")
      .select("*")
      .gte("created_at", hoy.toISOString())
      .order("created_at", { ascending: false });

    if (error) throw error;
    res.json({ ok: true, pedidos: data });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ─────────────────────────────────────────────────────────
//  API — Actualizar estado de pedido
// ─────────────────────────────────────────────────────────
app.patch("/api/pedidos/:id/estado", async (req, res) => {
  const { id } = req.params;
  const { estado } = req.body;

  const estadosValidos = ["pendiente", "preparando", "listo", "entregado"];
  if (!estadosValidos.includes(estado)) {
    return res.status(400).json({ ok: false, error: "Estado no válido" });
  }

  try {
    const { data, error } = await supabase
      .from("pedidos")
      .update({ estado, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select()
      .single();

    if (error) throw error;

    // Si el pedido está listo, notificar al cliente por WhatsApp
    if (estado === "listo" && data.telefono) {
      const nombre = data.nombre_cliente || "cliente";
      await enviarMensajeWhatsApp(
        data.telefono,
        `¡Hola ${nombre}! Tu pedido ya está listo 🥩✅\n\nCuando quieras pasas por la tienda. ¡Te esperamos! 👋`
      ).catch((e) => console.error("⚠️ No se pudo notificar al cliente:", e.message));
    }

    res.json({ ok: true, pedido: data });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ─────────────────────────────────────────────────────────
//  API — Obtener y actualizar productos/stock
// ─────────────────────────────────────────────────────────
app.get("/api/productos", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("productos")
      .select("*")
      .order("categoria");

    if (error) throw error;
    res.json({ ok: true, productos: data });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.patch("/api/productos/:id/stock", async (req, res) => {
  const { id } = req.params;
  const { stock_disponible } = req.body;

  try {
    const { data, error } = await supabase
      .from("productos")
      .update({ stock_disponible })
      .eq("id", id)
      .select()
      .single();

    if (error) throw error;
    res.json({ ok: true, producto: data });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ─────────────────────────────────────────────────────────
//  API — Estadísticas del día
// ─────────────────────────────────────────────────────────
app.get("/api/stats", async (req, res) => {
  try {
    const hoy = new Date();
    hoy.setHours(0, 0, 0, 0);

    const { data, error } = await supabase
      .from("pedidos")
      .select("estado")
      .gte("created_at", hoy.toISOString());

    if (error) throw error;

    const stats = {
      total: data.length,
      pendiente: data.filter((p) => p.estado === "pendiente").length,
      preparando: data.filter((p) => p.estado === "preparando").length,
      listo: data.filter((p) => p.estado === "listo").length,
      entregado: data.filter((p) => p.estado === "entregado").length,
    };

    res.json({ ok: true, stats });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

// ─────────────────────────────────────────────────────────
//  Ruta de salud — para verificar que el servidor funciona
// ─────────────────────────────────────────────────────────
app.get("/", (req, res) => {
  res.json({
    status: "✅ Al-Baraka API funcionando",
    version: "1.0.0",
    timestamp: new Date().toISOString(),
  });
});

// ─────────────────────────────────────────────────────────
//  Arrancar servidor
// ─────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`\n🥩 Al-Baraka API arrancada en puerto ${PORT}`);
  console.log(`📡 Webhook: http://localhost:${PORT}/webhook/whatsapp`);
  console.log(`📊 Dashboard API: http://localhost:${PORT}/api/pedidos\n`);
});
