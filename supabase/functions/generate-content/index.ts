
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  try {
    // 1. Перевірка авторизації
    const auth = req.headers.get("Authorization") || "";

    if (!auth.startsWith("Bearer ")) {
      return json({ error: "Потрібно увійти в акаунт." }, 401);
    }

    // 2. Отримання секретів
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_ANON_KEY");
    const groqKey = Deno.env.get("GROQ_API_KEY");

    if (!supabaseUrl || !supabaseKey || !groqKey) {
      console.error("Missing Supabase or Groq secrets");

      return json({
        error: "Не налаштовано GROQ_API_KEY або секрети Supabase.",
      }, 500);
    }

    // 3. Перевірка користувача
    const supabase = createClient(supabaseUrl, supabaseKey, {
      global: {
        headers: { Authorization: auth },
      },
    });

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return json({ error: "Сесія недійсна. Увійдіть знову." }, 401);
    }

    // 4. Перевірка блокування
    const { data: profile, error: profileError } = await supabase
      .from("profiles")
      .select("banned")
      .eq("id", user.id)
      .maybeSingle();

    if (profileError) {
      console.error("Profile check error:", profileError);
      return json({ error: "Не вдалося перевірити профіль." }, 500);
    }

    if (profile?.banned) {
      return json({ error: "Ваш акаунт заблоковано." }, 403);
    }

    // 5. Отримання параметрів
    const body = await req.json();

    const kind =
      body?.kind === "map"
        ? "map"
        : body?.kind === "theme"
          ? "theme"
          : null;

    const topic =
      typeof body?.topic === "string"
        ? body.topic.trim().slice(0, 500)
        : "";
    const bookTitle = typeof body?.bookTitle === "string" ? body.bookTitle.trim().slice(0, 120) : "";
    const bookSubject = typeof body?.bookSubject === "string" ? body.bookSubject.trim().slice(0, 80) : "";
    const bookText = typeof body?.bookText === "string" ? body.bookText.trim().slice(0, 7000) : "";

    const requestedCount = Number(body?.count) || 5;
    const count = Math.max(
      3,
      Math.min(kind === "map" ? 10 : (bookText ? 10 : 20), requestedCount),
    );

    if (!kind || topic.length < 3) {
      return json({
        error: "Вкажіть тип матеріалу й тему.",
      }, 400);
    }

    // 6. Інструкція для Groq
    let instructions = "";

    if (kind === "theme") {
      const sourceInstruction = bookText
        ? `
ДЖЕРЕЛО — ВИБРАНИЙ ШКІЛЬНИЙ ПІДРУЧНИК:
Назва: ${bookTitle || "Не вказано"}
Предмет: ${bookSubject || "Не вказано"}
Наведений фрагмент містить знайдений параграф підручника; позначки "СТОРІНКА" показують межі сторінок. Уважно проаналізуй увесь фрагмент від початку до кінця: визнач основні поняття, пояснення, приклади, підсумки та висновки. Особливо перевір останні сторінки фрагмента — там можуть бути завершення параграфа, висновки й важливі терміни. Створюй запитання за різними частинами параграфа, а не лише за першими абзацами. Використовуй тільки факти з підручника; не вигадуй відсутніх фактів. Якщо потрібний параграф не знайдений або матеріалу недостатньо, не підмінюй його іншою темою — поверни зрозуміле повідомлення про нестачу джерела у форматі JSON.

ФРАГМЕНТ ПІДРУЧНИКА:
${bookText}
` : "Підручник не вибрано: використовуй загальновідомі перевірені факти за темою.";

      instructions = `
Створи навчальний квіз ВИКЛЮЧНО українською мовою.

Завдання користувача: ${topic}
Предмет підручника: ${bookSubject || "не вказано"}
Назва підручника: ${bookTitle || "не вказано"}

${sourceInstruction}

Потрібно рівно ${count} запитань. Якщо вибрано підручник, усі запитання та відповіді мають спиратися на наданий текст підручника. Якщо користувач назвав номер теми або параграфа, використовуй знайдений саме цей матеріал. Розподіляй запитання між початком, серединою та кінцем переданого параграфа; обов'язково враховуй висновки й матеріал останніх сторінок. Не підмінюй його іншою темою.

Формат відповіді:
{
  "name": "Назва квізу",
  "qs": [
    {
      "q": "Запитання",
      "o": [
        "Правильна відповідь",
        "Неправильна відповідь 1",
        "Неправильна відповідь 2",
        "Неправильна відповідь 3"
      ]
    }
  ]
}

Перша відповідь у кожному питанні ОБОВ'ЯЗКОВО правильна.
Усі запитання повинні бути різноманітними.
Використовуй достовірні факти.
Поверни тільки JSON без Markdown.
`;
    } else {
      instructions = `
Створи навчальну географічну карту українською мовою.

Тема: ${topic}

Потрібно рівно ${count} точок.

Формат:
{
  "points": [
    {
      "n": "Назва місця",
      "c": "Короткий опис",
      "x": 24.0,
      "y": 48.0,
      "r": 50
    }
  ]
}

x — довгота від -180 до 180.
y — широта від -90 до 90.
r — радіус відповіді в кілометрах від 10 до 100.

Використовуй реальні географічні місця та правильні координати.
Поверни тільки JSON без Markdown.
`;
    }

    // 7. Запит до Groq
    const response = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${groqKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "openai/gpt-oss-20b",
          messages: [
            {
              role: "system",
              content: `
Ти — україномовний генератор навчальних матеріалів.
Усі поля відповіді мають бути українською мовою. Не вигадуй фактів і не приписуй підручнику інформацію, якої немає в переданому тексті.
Якщо користувач вибрав підручник, дотримуйся його тексту як основного джерела. Аналізуй позначки сторінок, увесь переданий фрагмент і його завершення. Якщо потрібного розділу немає в наданому фрагменті, поверни зрозуміле повідомлення про недостатність матеріалу у форматі JSON.
Поверни лише валідний JSON відповідно до заданої структури.
`,
            },
            {
              role: "user",
              content: instructions,
            },
          ],
          response_format: {
            type: "json_object",
          },
          max_completion_tokens: 1400,
          temperature: 0.4,
        }),
      },
    );

    // 8. Обробка помилок Groq
    if (!response.ok) {
      const errorText = await response.text();

      console.error(
        "GROQ API ERROR:",
        response.status,
        errorText.slice(0, 1000),
      );

      if (response.status === 401) {
        return json({
          error: "Неправильний GROQ_API_KEY.",
        }, 502);
      }

      if (response.status === 429) {
        return json({
          error: "Досягнуто ліміт Groq. Спробуйте пізніше.",
        }, 429);
      }

      return json({
        error: "Помилка Groq API. Перевірте налаштування.",
      }, 502);
    }

    // 9. Отримання результату
    const payload = await response.json();

    const raw = payload?.choices?.[0]?.message?.content;

    if (typeof raw !== "string") {
      return json({
        error: "ШІ не повернув результат.",
      }, 502);
    }

    let result: any;

    try {
      result = JSON.parse(raw);
    } catch {
      return json({
        error: "ШІ повернув некоректний JSON.",
      }, 502);
    }

    // 10. Перевірка квізу
    if (kind === "theme") {
      if (
        typeof result.name !== "string" ||
        !Array.isArray(result.qs)
      ) {
        return json({
          error: "Некоректна структура квізу.",
        }, 502);
      }

      result.qs = result.qs
        .slice(0, count)
        .filter(
          (q: any) =>
            typeof q?.q === "string" &&
            Array.isArray(q.o) &&
            q.o.length >= 2,
        )
        .map((q: any) => ({
          q: q.q.slice(0, 300),
          o: q.o
            .slice(0, 4)
            .map((v: unknown) => String(v).slice(0, 200)),
        }));

      if (result.qs.length < 3) {
        return json({
          error: "Не вдалося створити достатньо запитань.",
        }, 502);
      }

      result.name = result.name.slice(0, 100);
    }

    // 11. Перевірка карти
    if (kind === "map") {
      if (!Array.isArray(result.points)) {
        return json({
          error: "Некоректна структура карти.",
        }, 502);
      }

      result.points = result.points
        .slice(0, count)
        .filter(
          (p: any) =>
            typeof p?.n === "string" &&
            typeof p?.c === "string" &&
            Number.isFinite(Number(p.x)) &&
            Number.isFinite(Number(p.y)) &&
            Math.abs(Number(p.x)) <= 180 &&
            Math.abs(Number(p.y)) <= 90,
        )
        .map((p: any) => ({
          n: p.n.slice(0, 40),
          c: p.c.slice(0, 300),
          x: Number(p.x),
          y: Number(p.y),
          r: Math.max(10, Math.min(1500, Number(p.r) || 50)),
        }));

      if (result.points.length < 3) {
        return json({
          error: "Не вдалося створити достатньо точок карти.",
        }, 502);
      }
    }

    // 12. Повернення результату
    return json({ result });

  } catch (error) {
    console.error("GENERATOR ERROR:", error);

    return json({
      error: "Внутрішня помилка генератора.",
    }, 500);
  }
});
