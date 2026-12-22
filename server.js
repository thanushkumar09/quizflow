import express from "express";
import cors from "cors";
import Database from "better-sqlite3";
import crypto from "crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { z } from "zod";

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static("public"));

// --- SQLite Database (ZERO AI inside) ---
const db = new Database("quizflow.db");
db.exec(`
  CREATE TABLE IF NOT EXISTS quizzes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    questions TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )
`);

const getQuiz = (id) => {
  const row = db.prepare("SELECT * FROM quizzes WHERE id = ?").get(id);
  if (!row) return null;
  return { ...row, questions: JSON.parse(row.questions) };
};

// --- REST API (For Web App & Manual Editing) ---
app.get("/api/quizzes", (req, res) => {
  const rows = db.prepare("SELECT * FROM quizzes ORDER BY created_at DESC").all();
  res.json(rows.map((r) => ({ ...r, questions: JSON.parse(r.questions) })));
});

app.get("/api/quizzes/:id", (req, res) => {
  const quiz = getQuiz(req.params.id);
  if (!quiz) return res.status(404).json({ error: "Quiz not found" });
  res.json(quiz);
});

app.post("/api/quizzes", (req, res) => {
  const { title, description = "", questions = [] } = req.body;
  const id = crypto.randomBytes(4).toString("hex");
  db.prepare("INSERT INTO quizzes (id, title, description, questions) VALUES (?, ?, ?, ?)")
    .run(id, title, description, JSON.stringify(questions));
  res.status(201).json(getQuiz(id));
});

app.put("/api/quizzes/:id", (req, res) => {
  const existing = getQuiz(req.params.id);
  if (!existing) return res.status(404).json({ error: "Quiz not found" });
  const title = req.body.title ?? existing.title;
  const description = req.body.description ?? existing.description;
  const questions = req.body.questions ?? existing.questions;
  db.prepare("UPDATE quizzes SET title = ?, description = ?, questions = ? WHERE id = ?")
    .run(title, description, JSON.stringify(questions), req.params.id);
  res.json(getQuiz(req.params.id));
});

app.delete("/api/quizzes/:id", (req, res) => {
  db.prepare("DELETE FROM quizzes WHERE id = ?").run(req.params.id);
  res.json({ deleted: true });
});

// --- Helper to build MCP Server instance ---
function createMcpServer() {
  const server = new McpServer({
    name: "QuizFlow",
    version: "1.0.0",
  });

  server.tool(
    "create_quiz",
    "Create a new live shareable quiz in QuizFlow",
    {
      title: z.string().describe("Quiz title"),
      description: z.string().optional().describe("Short description"),
      questions: z.array(
        z.object({
          question: z.string(),
          options: z.array(z.string()).min(2),
          answer: z.number().describe("Index of correct option (0-based)"),
        })
      ),
    },
    async ({ title, description = "", questions }) => {
      const id = crypto.randomBytes(4).toString("hex");
      db.prepare("INSERT INTO quizzes (id, title, description, questions) VALUES (?, ?, ?, ?)")
        .run(id, title, description, JSON.stringify(questions));
      return {
        content: [
          {
            type: "text",
            text: `Quiz "${title}" created! ID: ${id}. Open QuizFlow to view, edit, or share it.`,
          },
        ],
      };
    }
  );

  server.tool("list_quizzes", "List all quizzes saved in QuizFlow", {}, async () => {
    const rows = db.prepare("SELECT id, title, description FROM quizzes ORDER BY created_at DESC").all();
    return {
      content: [{ type: "text", text: JSON.stringify(rows, null, 2) }],
    };
  });

  return server;
}

// --- Streamable HTTP MCP Endpoint (POST /mcp) — Used by Claude.ai ---
app.post("/mcp", async (req, res) => {
  try {
    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // Stateless mode — works seamlessly on Render
    });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("MCP POST error:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// --- Legacy SSE Transport Endpoints (GET /mcp & POST /messages) ---
const transports = {};
app.get("/mcp", async (req, res) => {
  const server = createMcpServer();
  const transport = new SSEServerTransport("/messages", res);
  transports[transport.sessionId] = transport;
  res.on("close", () => {
    delete transports[transport.sessionId];
    server.close();
  });
  await server.connect(transport);
});

app.post("/messages", async (req, res) => {
  const transport = transports[req.query.sessionId];
  if (transport) {
    await transport.handlePostMessage(req, res, req.body);
  } else {
    res.status(400).send("Session not found");
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`QuizFlow running on http://localhost:${PORT}`));