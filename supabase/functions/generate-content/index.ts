// Supabase Edge Function: generate-content
// Required secret: GROQ_API_KEY
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const auth = req.headers.get("Authorization") || "";
    if (!auth.startsWith("Bearer ")) return json({ error: "Потрібно увійти в акаунт." }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const apiKey = Deno.env.get("GROQ_API_KEY");
    if (!supabaseUrl || !anonKey || !apiKey) return json({ error: "На сервері не налаштовані секрети Supabase або Groq. Додайте GROQ_API_KEY у Supabase Secrets." }, 500);

    const supabase = createClient(supabaseUrl, anonKey, { global: { headers: { Authorization: auth } } });
    const { data: { user }, error: userError } = await supabase.auth.getUser();
    if (userError || !user) return json({ error: "Сесія недійсна. Увійдіть знову." }, 401);

    const { data: profile } = await supabase.from("profiles").select("banned").eq("id", user.id).maybeSingle();
    if (profile?.banned) return json({ error: "Ваш акаунт заблоковано." }, 403);

    const body = await req.json();
    const kind = body?.kind === "map" ? "map" : body?.kind === "theme" ? "theme" : null;
    const topic = typeof body?.topic === "string" ? body.topic.trim().slice(0, 500) : "";
    const count = Math.max(3, Math.min(kind === "map" ? 10 : 20, Number(body?.count) || 5));
    if (!kind || topic.length < 3) return json({ error: "Вкажіть тип матеріалу й тему (не менше 3 символів)." }, 400);

    const instructions = kind === "theme"
      ? `Створи навчальний квіз українською мовою на тему: ${topic}. Поверни ТІЛЬКИ JSON-об'єкт такого формату: {"name":"коротка назва до 30 символів","qs":[{"q":"запитання","o":["правильна відповідь","неправильна 1","неправильна 2","неправильна 3"]}]}. Створи рівно ${count} різноманітних запитань. У кожному питанні перша відповідь ОБОВ'ЯЗКОВО правильна, інші три — правдоподібні, але неправильні. Не додавай markdown, пояснень або додаткових полів. Факти перевіряй, не вигадуй.`
      : `Створи навчальну географічну карту українською мовою на тему: ${topic}. Поверни ТІЛЬКИ JSON-об'єкт такого формату: {"points":[{"n":"назва місця","c":"коротка підказка або опис","x":24.0,"y":48.0,"r":50}]}. Створи рівно ${count} різних реальних місць. x — довгота від -180 до 180, y — широта від -90 до 90, r — радіус правильної відповіді в кілометрах (10–100). Координати мають відповідати названим місцям, не вигадуй місця чи координати. Якщо не впевнений у точці, обери добре відоме місце з надійно відомими координатами. Не додавай markdown чи інших полів.`;

    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-oss-20b",
        messages: [
          { role: "system", content: "Ти створюєш якісні навчальні матеріали. Відповідай лише валідним JSON." },
          { role: "user", content: instructions },
        ],
        response_format: { type: "json_object" },
        temperature: 0.5,
      }),
    });
    if (!response.ok) {
      const detail = await response.text();
      console.error("Groq API error", response.status, detail.slice(0, 1000));
      if (response.status === 401) return json({ error: "Ключ Groq недійсний. Перевірте GROQ_API_KEY у Supabase Secrets." }, 502);
      if (response.status === 429) return json({ error: "Досягнуто безкоштовний ліміт Groq. Зачекайте трохи й спробуйте ще раз." }, 429);
      return json({ error: "Сервіс ШІ тимчасово недоступний. Перевірте налаштування Groq та спробуйте пізніше." }, 502);
    }

    const payload = await response.json();
    const raw = payload?.choices?.[0]?.message?.content;
    if (typeof raw !== "string") return json({ error: "ШІ не повернув результат." }, 502);
    let result;
    try { result = JSON.parse(raw); } catch { return json({ error: "ШІ повернув некоректний JSON. Спробуйте ще раз." }, 502); }

    if (kind === "theme") {
      if (typeof result.name !== "string" || !Array.isArray(result.qs)) return json({ error: "Некоректна структура квізу." }, 502);
      result.qs = result.qs.slice(0, count).filter((q: any) => typeof q?.q === "string" && Array.isArray(q.o) && q.o.length >= 2)
        .map((q: any) => ({ q: q.q.slice(0, 300), o: q.o.slice(0, 4).map((v: unknown) => String(v).slice(0, 200)) }));
      if (result.qs.length < 3) return json({ error: "Не вдалося створити достатньо запитань." }, 502);
    } else {
      if (!Array.isArray(result.points)) return json({ error: "Некоректна структура карти." }, 502);
      result.points = result.points.slice(0, count).filter((p: any) => typeof p?.n === "string" && typeof p?.c === "string" && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)) && Math.abs(Number(p.x)) <= 180 && Math.abs(Number(p.y)) <= 90)
        .map((p: any) => ({ n: p.n.slice(0, 40), c: p.c.slice(0, 300), x: Number(p.x), y: Number(p.y), r: Math.max(10, Math.min(1500, Number(p.r) || 50)) }));
      if (result.points.length < 3) return json({ error: "Не вдалося створити достатньо точок карти." }, 502);
    }

    return json({ result });
  } catch (error) {
    console.error("generate-content error", error);
    return json({ error: "Внутрішня помилка генератора." }, 500);
  }
});
