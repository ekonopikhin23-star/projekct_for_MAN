
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const guestRequests = new Map<string, number[]>();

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
    // Генератор доступний гостям. Для авторизованих користувачів зберігаємо перевірку бану.
    const auth = req.headers.get("Authorization") || "";
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const supabaseKey = Deno.env.get("SUPABASE_ANON_KEY");
    const groqKey = Deno.env.get("GROQ_API_KEY");

    if (!supabaseUrl || !supabaseKey || !groqKey) {
      console.error("Missing Supabase or Groq secrets");
      return json({ error: "Не налаштовано GROQ_API_KEY або секрети Supabase." }, 500);
    }

    const ip = req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
    const now = Date.now();
    const recent = (guestRequests.get(ip) || []).filter(t => now - t < 10 * 60 * 1000);
    if (recent.length >= 12) {
      return json({ error: "Забагато запитів. Спробуйте ще раз через кілька хвилин." }, 429);
    }
    recent.push(now);
    guestRequests.set(ip, recent);

    let user: { id: string } | null = null;
    if (auth.startsWith("Bearer ")) {
      const supabase = createClient(supabaseUrl, supabaseKey, {
        global: { headers: { Authorization: auth } },
      });
      const { data } = await supabase.auth.getUser();
      user = data?.user ? { id: data.user.id } : null;
    }

    if (user) {
      const supabase = createClient(supabaseUrl, supabaseKey);
      const { data: profile, error: profileError } = await supabase
        .from("profiles")
        .select("banned")
        .eq("id", user.id)
        .maybeSingle();
      if (profileError) {
        console.error("Profile check error:", profileError);
        return json({ error: "Не вдалося перевірити профіль." }, 500);
      }
      if (profile?.banned) return json({ error: "Ваш акаунт заблоковано." }, 403);
    }

    // Отримання параметрів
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
      Math.min(kind === "map" ? 10 : (bookText ? 5 : 20), requestedCount),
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

    // 7. Запит до Groq. Якщо модель не проходить JSON-валідацію,
    // повторюємо запит до резервної моделі з більшим лімітом відповіді.
    const messages = [
      {
        role: "system",
        content: `
Ти — україномовний генератор навчальних матеріалів.
Поверни лише один валідний JSON-об'єкт без Markdown, коментарів чи тексту до/після JSON.
Дотримуйся точної структури, яку задав користувач. Усі рядки мають бути коректно екрановані.
Не додавай зайвих полів. Не обрізай JSON і не завершуй відповідь до закриття всіх дужок.
Якщо даних недостатньо, поверни JSON з полем "error".
`,
      },
      { role: "user", content: instructions },
    ];

    const requestGroq = (model: string, maxTokens: number) =>
      fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${groqKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages,
          response_format: { type: "json_object" },
          max_completion_tokens: maxTokens,
          temperature: 0.2,
        }),
      });

    let response = await requestGroq("openai/gpt-oss-20b", 2200);
    if (!response.ok && response.status === 400) {
      const firstError = await response.clone().text();
      if (firstError.includes("json_validate_failed")) {
        console.warn("Groq JSON validation failed; retrying with fallback model.");
        response = await requestGroq("llama-3.3-70b-versatile", 2200);
      }
    }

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
        error: "Groq не зміг сформувати валідний JSON (HTTP " + response.status + "). Спробуйте скоротити тему або повторити запит.",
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

    // 10. Перевірка та нормалізація квізу
    if (kind === "theme") {
      // Якщо модель повернула пояснення про відсутність матеріалу — покажемо його користувачу.
      if (typeof result?.error === "string") {
        return json({ error: result.error.slice(0, 500) }, 422);
      }

      // Різні моделі можуть називати однакові поля по-різному.
      // Зводимо поширені варіанти до формату сайту: { name, qs: [{ q, o }] }.
      if (result && typeof result === "object") {
        result = result.quiz && typeof result.quiz === "object" ? result.quiz
          : result.data && typeof result.data === "object" ? result.data
          : result.content && typeof result.content === "object" ? result.content
          : result;
      }

      const quizName = result?.name ?? result?.title ?? result?.quizName ?? result?.quiz_title;
      const rawQuestions = result?.qs ?? result?.questions ?? result?.items ?? result?.tasks;

      if (!Array.isArray(rawQuestions)) {
        const keys = result && typeof result === "object" ? Object.keys(result).join(", ") : typeof result;
        return json({
          error: "ШІ повернув квіз у незнайомому форматі. Отримані поля: " + (keys || "немає") + ". Спробуйте ще раз.",
        }, 502);
      }

      result = {
        name: String(quizName || topic || "Квіз").slice(0, 100),
        qs: rawQuestions.slice(0, count).map((q: any) => {
          const questionText = q?.q ?? q?.question ?? q?.text ?? q?.prompt;
          const rawOptions = q?.o ?? q?.options ?? q?.answers ?? q?.choices;
          if (typeof questionText !== "string" || !Array.isArray(rawOptions)) return null;

          let options = rawOptions.map((v: any) => {
            if (typeof v === "string" || typeof v === "number") return String(v).slice(0, 200);
            return String(v?.text ?? v?.answer ?? v?.value ?? v?.label ?? "").slice(0, 200);
          }).filter(Boolean);

          // Якщо правильна відповідь позначена окремо, переносимо її на перше місце.
          const correctValue = q?.correctAnswer ?? q?.correct_answer ?? q?.answer ?? q?.correct;
          const correctIndex = Number(q?.correctIndex ?? q?.correct_index);
          if (Number.isInteger(correctIndex) && correctIndex >= 0 && correctIndex < options.length) {
            const [correct] = options.splice(correctIndex, 1);
            options.unshift(correct);
          } else if (typeof correctValue === "string") {
            const index = options.findIndex(v => v.trim() === correctValue.trim());
            if (index > 0) {
              const [correct] = options.splice(index, 1);
              options.unshift(correct);
            }
          } else if (Array.isArray(rawOptions)) {
            const markedIndex = rawOptions.findIndex((v: any) => v?.correct === true || v?.isCorrect === true || v?.is_correct === true);
            if (markedIndex > 0 && markedIndex < options.length) {
              const [correct] = options.splice(markedIndex, 1);
              options.unshift(correct);
            }
          }

          return options.length >= 2
            ? { q: questionText.slice(0, 300), o: options.slice(0, 4) }
            : null;
        }).filter(Boolean),
      };

      if (result.qs.length < 3) {
        return json({
          error: "ШІ повернув менше трьох придатних запитань. Спробуйте ще раз або скоротіть тему.",
        }, 502);
      }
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
