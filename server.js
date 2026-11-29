import "dotenv/config";
import express from "express";
import Replicate from "replicate";
import Anthropic from "@anthropic-ai/sdk";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { addPlugins } from "./plugin.js";

const run = promisify(execFile);
const replicate = new Replicate();   // reads REPLICATE_API_TOKEN
const claude = new Anthropic();      // reads ANTHROPIC_API_KEY

// ---------- Settings you can change ----------
const SCRIPT_MODEL = "claude-sonnet-5-5";
const VIDEO_MODEL = "minimax/video-01";        // check exact name on replicate.com
const VOICE_MODEL = "minimax/speech-02-turbo"; // check exact name on replicate.com
const SCENES = 24;        // 24 scenes x about 8 seconds = about 3.2 minutes
const CONCURRENCY = 3;    // how many scenes are made at the same time
const QUESTIONS = 7;      // research questions per topic

// Change the input fields here if your chosen voice model wants different ones
const voiceInput = (text) => ({ text });

const STYLES = {
  cartoon: "Bright colorful 2D cartoon style, friendly and child-safe",
  anime: "Anime style, soft colors, detailed underwater backgrounds",
  "3d": "3D animated style, smooth lighting, colorful and friendly",
};

const jobs = new Map();
const setStep = (job, step, percent) => Object.assign(job, { step, percent });

// ---------- Helpers ----------
const textOf = (msg) =>
  msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");

const parseJson = (text) =>
  JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));

async function retry(fn, tries = 3) {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) { if (i >= tries) throw e; }
  }
}

async function download(output, file) {
  const item = Array.isArray(output) ? output[0] : output;
  let buf;
  if (item && typeof item.blob === "function") {
    buf = Buffer.from(await (await item.blob()).arrayBuffer());
  } else {
    buf = Buffer.from(await (await fetch(String(item))).arrayBuffer());
  }
  await fs.writeFile(file, buf);
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i], i);
    }
  }));
  return results;
}

// ---------- Connectors (connectors.json) ----------
async function loadConnectors() {
  try {
    const list = JSON.parse(await fs.readFile("connectors.json", "utf8"));
    return list.filter((c) => c.enabled);
  } catch { return []; }
}

async function callConnector(c, query) {
  const fill = (s) => s.replace(/\$\{(\w+)\}/g, (_, k) => process.env[k] || "");
  const url = fill(c.url).replace("{query}", encodeURIComponent(query));
  const headers = Object.fromEntries(
    Object.entries(c.headers || {}).map(([k, v]) => [k, fill(v)])
  );
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  const body = (await res.text()).slice(0, 4000);
  return `[${c.name}] ${body}`;
}

async function searchConnectors(query) {
  const list = await loadConnectors();
  const out = await Promise.all(
    list.map((c) => callConnector(c, query).catch((e) => `[${c.name}] failed: ${e.message}`))
  );
  return out.join("\n\n") || "No connectors are enabled.";
}

// ---------- Deep research ----------
async function planQuestions(topic) {
  const msg = await claude.messages.create({
    model: SCRIPT_MODEL,
    max_tokens: 1500,
    messages: [{
      role: "user",
      content:
        `A teacher wants an educational video about: "${topic}".\n` +
        `List ${QUESTIONS} specific research questions that cover everything a student should learn ` +
        `(for example size, age, lifespan, diet, habitat, how it moves, how it grows, surprising facts).\n` +
        `Return ONLY JSON: {"questions": ["..."]}`,
    }],
  });
  return parseJson(textOf(msg)).questions.slice(0, QUESTIONS);
}

// Claude searches the web and your connectors for ONE question
async function researchQuestion(question) {
  const tools = [
    { type: "web_search_20250305", name: "web_search", max_uses: 3 },
    {
      name: "search_connectors",
      description: "Search the user's plugged-in sources (for example Wikipedia). Input is a short search query.",
      input_schema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  ];
  const messages = [{
    role: "user",
    content:
      `Research this question for a children's science video: "${question}"\n` +
      `Use reliable sources (museums, universities, NOAA, NASA, WWF, encyclopedias). ` +
      `Reply with 3 to 5 short, concrete facts. After every fact write its source website in brackets. ` +
      `If sources disagree, give the range and say so. Never guess.`,
  }];

  for (let turn = 0; turn < 6; turn++) {
    const msg = await claude.messages.create({
      model: SCRIPT_MODEL, max_tokens: 2000, tools, messages,
    });
    const calls = msg.content.filter((b) => b.type === "tool_use");
    if (msg.stop_reason !== "tool_use" || calls.length === 0) return textOf(msg);

    messages.push({ role: "assistant", content: msg.content });
    const results = [];
    for (const call of calls) {
      results.push({
        type: "tool_result",
        tool_use_id: call.id,
        content: await searchConnectors(call.input.query),
      });
    }
    messages.push({ role: "user", content: results });
  }
  return "No answer found.";
}

// Merge everything into one clean fact sheet
async function buildFactSheet(topic, notes) {
  const msg = await claude.messages.create({
    model: SCRIPT_MODEL,
    max_tokens: 4000,
    messages: [{
      role: "user",
      content:
        `Topic: "${topic}".\nBelow are research notes with sources.\n\n${notes}\n\n` +
        `Build one fact sheet. Keep only facts that have a source. Remove duplicates. ` +
        `If sources disagree, keep the range and mark it "approximately". Drop anything doubtful.\n` +
        `Return ONLY JSON: {"facts": [{"fact": "...", "source": "website"}]}`,
    }],
  });
  return parseJson(textOf(msg)).facts;
}

// ---------- Script, then review ----------
async function writeScript(topic, facts) {
  const msg = await claude.messages.create({
    model: SCRIPT_MODEL,
    max_tokens: 8000,
    messages: [{
      role: "user",
      content:
        `Write an educational video script in English for children aged 8 to 14 about: "${topic}".\n` +
        `Use ONLY these verified facts. Do not add any other numbers or claims:\n${JSON.stringify(facts)}\n\n` +
        `Return ONLY JSON: {"title": "...", "scenes": [{"narration": "...", "visual": "..."}]}\n` +
        `Rules:\n- Exactly ${SCENES} scenes.\n` +
        `- Each narration is 18 to 22 words, friendly and clear.\n` +
        `- Each visual is ONE sentence describing a single simple moving scene. No text, no letters, no people.\n` +
        `- First scene introduces the topic. Last scene is a short summary.\n` +
        `- Explain ideas in a logical order, like a good teacher.`,
    }],
  });
  return parseJson(textOf(msg));
}

async function reviewScript(topic, facts, script) {
  const msg = await claude.messages.create({
    model: SCRIPT_MODEL,
    max_tokens: 8000,
    messages: [{
      role: "user",
      content:
        `You are a strict science teacher checking a video script about "${topic}".\n` +
        `Verified facts: ${JSON.stringify(facts)}\n` +
        `Script: ${JSON.stringify(script)}\n\n` +
        `Check every narration against the facts. Fix any wrong, unsupported or confusing sentence. ` +
        `Fix visuals that show something different from the narration. Keep exactly ${SCENES} scenes.\n` +
        `Return ONLY the corrected JSON in the same shape: {"title": "...", "scenes": [...]}`,
    }],
  });
  return parseJson(textOf(msg));
}

// ---------- One scene = clip + voice, joined ----------
async function makeScene(i, scene, style, dir) {
  const video = path.join(dir, `s${i}.mp4`);
  const audio = path.join(dir, `s${i}.audio`);
  const merged = path.join(dir, `m${String(i).padStart(2, "0")}.mp4`);

  const [v, a] = await Promise.all([
    replicate.run(VIDEO_MODEL, { input: { prompt: `${STYLES[style]}. ${scene.visual}` } }),
    replicate.run(VOICE_MODEL, { input: voiceInput(scene.narration) }),
  ]);
  await download(v, video);
  await download(a, audio);

  const probe = await run("ffprobe", [
    "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", audio,
  ]);
  const seconds = (parseFloat(probe.stdout) + 0.4).toFixed(2);

  // Loop the short clip until the voice-over ends
  await run("ffmpeg", [
    "-y", "-stream_loop", "-1", "-i", video, "-i", audio, "-t", seconds,
    "-map", "0:v", "-map", "1:a",
    "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=24",
    "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "44100", "-ac", "2",
    merged,
  ]);
  return merged;
}

// ---------- The whole job ----------
async function processJob(id, topic, style) {
  const job = jobs.get(id);
  const dir = path.join("output", id);
  try {
    await fs.mkdir(dir, { recursive: true });

    // Stage 1: plan the research
    setStep(job, "Planning the research...", 3);
    const questions = await retry(() => planQuestions(topic));

    // Stage 2: research every question
    const notes = [];
    for (let i = 0; i < questions.length; i++) {
      setStep(job, `Researching ${i + 1} of ${questions.length}: ${questions[i]}`,
              5 + Math.round((i / questions.length) * 15));
      const answer = await retry(() => researchQuestion(questions[i]), 2);
      notes.push(`QUESTION: ${questions[i]}\n${answer}`);
    }

    // Stage 3: fact sheet
    setStep(job, "Checking and combining the facts...", 22);
    const facts = await retry(() => buildFactSheet(topic, notes.join("\n\n")));
    job.sources = [...new Set(facts.map((f) => f.source))];

    // Stage 4: script
    setStep(job, "Writing the script from the verified facts...", 26);
    let script = await retry(() => writeScript(topic, facts));

    // Stage 5: teacher review
    setStep(job, "A science teacher is reviewing the script...", 30);
    script = await retry(() => reviewScript(topic, facts, script));
    job.title = script.title;
    await fs.writeFile(path.join(dir, "script.txt"),
      script.scenes.map((s, n) => `Scene ${n + 1}: ${s.narration}`).join("\n\n"));
    await fs.writeFile(path.join(dir, "facts.json"), JSON.stringify(facts, null, 2));
    job.scriptUrl = `/output/${id}/script.txt`;

    // Animate every scene
    let done = 0;
    const clips = await pool(script.scenes, CONCURRENCY, async (scene, i) => {
      const file = await retry(() => makeScene(i, scene, style, dir));
      done++;
      setStep(job, `Animating scene ${done} of ${script.scenes.length}...`,
              35 + Math.round((done / script.scenes.length) * 58));
      return file;
    });

    setStep(job, "Joining all scenes into one video...", 96);
    clips.sort();
    const list = clips.map((f) => `file '${path.basename(f)}'`).join("\n");
    await fs.writeFile(path.join(dir, "list.txt"), list);
    await run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", "list.txt", "-c", "copy", "final.mp4"], { cwd: dir });

    job.videoUrl = `/output/${id}/final.mp4`;
    job.status = "done";
    setStep(job, "Your video is ready!", 100);
  } catch (e) {
    job.status = "error";
    job.error = e.message;
  }
}

// ---------- Start a job (used by the page, the API and Claude) ----------
function startJob(topic, style) {
  const clean = String(topic || "").trim().slice(0, 200);
  if (clean.length < 3) throw new Error("Please enter a topic.");
  const useStyle = STYLES[style] ? style : "cartoon";
  const id = crypto.randomUUID();
  jobs.set(id, { status: "working", step: "Starting...", percent: 0 });
  processJob(id, clean, useStyle);
  return id;
}

// ---------- Web server ----------
const app = express();
app.use(express.json());
app.use(express.static("public"));
app.use("/output", express.static("output"));

app.post("/api/generate", (req, res) => {
  try {
    res.json({ id: startJob(req.body.topic, req.body.style) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.get("/api/status/:id", (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: "Job not found." });
  res.json(job);
});

addPlugins(app, {
  startJob,
  getJob: (id) => jobs.get(id),
  publicUrl: process.env.PUBLIC_URL || "http://localhost:3000",
  apiKey: process.env.SITE_API_KEY,
});

app.listen(3000, () => console.log("Open http://localhost:3000"));
