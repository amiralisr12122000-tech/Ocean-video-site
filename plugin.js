import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export function addPlugins(app, { startJob, getJob, publicUrl, apiKey }) {
  // Allow other websites to call the API
  app.use("/api", (req, res, next) => {
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });

  // Key check for outside programs (the site's own page does not need it)
  const needKey = (req, res, next) => {
    const sent = (req.get("Authorization") || "").replace("Bearer ", "");
    if (!apiKey || sent !== apiKey) return res.status(401).json({ error: "Missing or wrong API key." });
    next();
  };

  // Public API: start a video and check progress
  app.post("/v1/videos", needKey, (req, res) => {
    const id = startJob(req.body.topic, req.body.style);
    res.json({ id, statusUrl: `${publicUrl}/v1/videos/${id}` });
  });
  app.get("/v1/videos/:id", needKey, (req, res) => {
    const job = getJob(req.params.id);
    if (!job) return res.status(404).json({ error: "Job not found." });
    res.json({ ...job, videoUrl: job.videoUrl ? publicUrl + job.videoUrl : undefined });
  });

  // Embed widget: <script src="PUBLIC_URL/embed.js"></script>
  app.get("/embed.js", (req, res) => {
    res.type("application/javascript").send(
      `(function(){var f=document.createElement('iframe');` +
      `f.src='${publicUrl}/';f.style.cssText='width:100%;height:900px;border:0;border-radius:16px';` +
      `var s=document.currentScript;s.parentNode.insertBefore(f,s);})();`
    );
  });

  // Claude connector (MCP): Claude can start and check videos
  app.post("/mcp", needKey, async (req, res) => {
    const server = new McpServer({ name: "ocean-video-maker", version: "1.0.0" });

    server.tool(
      "create_video",
      "Start an animated educational video about a topic. Returns a job id.",
      { topic: z.string(), style: z.enum(["cartoon", "anime", "3d"]).optional() },
      async ({ topic, style }) => {
        const id = startJob(topic, style);
        return { content: [{ type: "text", text: `Started job ${id}. Check it with get_video.` }] };
      }
    );

    server.tool(
      "get_video",
      "Check a video job. Returns progress, or the video link when done.",
      { id: z.string() },
      async ({ id }) => {
        const job = getJob(id);
        const text = !job ? "Job not found."
          : job.status === "done" ? `Ready: ${publicUrl}${job.videoUrl}`
          : job.status === "error" ? `Failed: ${job.error}`
          : `${job.step} (${job.percent}%)`;
        return { content: [{ type: "text", text }] };
      }
    );

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
}
