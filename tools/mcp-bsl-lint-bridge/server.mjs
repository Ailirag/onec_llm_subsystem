import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const HOST = process.env.MCP_BSL_LINT_HOST || "127.0.0.1";
const PORT = Number(process.env.MCP_BSL_LINT_PORT || 8787);
const AUTH_TOKEN = (process.env.MCP_BSL_LINT_TOKEN || "").trim();
const GT_1C_LINT_BIN = (process.env.GT_1C_LINT_BIN || "").trim();
const BSL_ANALYZER_BIN = (process.env.BSL_ANALYZER_BIN || "").trim();
const BSL_ANALYZER_CONFIG_ROOT = (process.env.BSL_ANALYZER_CONFIG_ROOT || "").trim();
const MAX_BODY_BYTES = Number(process.env.MCP_BSL_LINT_MAX_BODY_BYTES || 512 * 1024);
const MAX_CODE_CHARS = Number(process.env.MCP_BSL_LINT_MAX_CODE_CHARS || 200_000);
const TOOL_TIMEOUT_MS = Number(process.env.MCP_BSL_LINT_TIMEOUT_MS || 15_000);

const SUPPORTED_PROTOCOLS = new Set(["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"]);
const DEFAULT_PROTOCOL = "2025-11-25";
const MODERN_PROTOCOL = "2026-07-28";
const sessions = new Map();

const BANNED_QUERY_FUNCTIONS = [
  "ПУСТАЯСТРОКА", "ISBLANKSTRING",
  "СОКРЛП", "СОКРЛ", "СОКРП", "TRIMALL", "TRIML", "TRIMR",
  "ТЕКУЩАЯДАТА", "ТЕКУЩАЯДАТАСЕАНСА", "CURRENTDATE", "CURRENTDATEOFSESSION",
  "ЗНАЧЕНИЕЗАПОЛНЕНО", "VALUEISFILLED",
  "НРЕГ", "ВРЕГ", "LOWER", "UPPER",
  "СТРНАЙТИ", "СТРЗАМЕНИТЬ", "ФОРМАТ", "СТРШАБЛОН",
  "STRFIND", "STRREPLACE", "FORMAT", "STRTEMPLATE",
];

function binaryExists(filePath) {
  return Boolean(filePath) && fs.existsSync(filePath);
}

function constantTimeTokenMatch(provided, expected) {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function checkAuth(req) {
  if (!AUTH_TOKEN) return true;
  const header = String(req.headers.authorization || "");
  if (!header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length).trim();
  return constantTimeTokenMatch(provided, AUTH_TOKEN);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    ...extraHeaders,
  });
  res.end(body);
}

function jsonRpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error };
}

function runProcess(command, args, stdinText, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let finished = false;

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        child.kill("SIGKILL");
        reject(new Error(`Analyzer timed out after ${timeoutMs} ms`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(err);
      }
    });
    child.on("close", (code) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      }
    });

    if (stdinText !== undefined && stdinText !== null) {
      child.stdin.write(stdinText, "utf8");
    }
    child.stdin.end();
  });
}

function normalizeSeverity(raw, blocking = false) {
  const value = String(raw || "").toLowerCase();
  if (blocking || value === "blocker" || value === "critical" || value === "error" || value === "major") {
    return "error";
  }
  if (value === "warning" || value === "minor") {
    return "warning";
  }
  return "hint";
}

function sanitizeFileName(rawName) {
  const cleaned = String(rawName || "CommonModules/Snippet/Ext/Module.bsl")
    .replace(/\\/g, "/")
    .replace(/\.\.+/g, "")
    .replace(/^\/+/, "");
  return cleaned.endsWith(".bsl") ? cleaned : `${cleaned}.bsl`;
}

async function runGt1cLint(code, fileName, providers) {
  if (!binaryExists(GT_1C_LINT_BIN)) {
    return { active: false, findings: [] };
  }
  const args = ["check-snippet", "--file-name", fileName];
  for (const provider of providers) {
    args.push("--provider", provider);
  }
  const { stdout } = await runProcess(GT_1C_LINT_BIN, args, code, TOOL_TIMEOUT_MS);
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { active: true, findings: [] };
  }
  const parsed = JSON.parse(trimmed);
  const findings = (parsed.findings || []).map((item) => ({
    source: "gt-1c-lint",
    rule: String(item.rule || "LINT"),
    severity: normalizeSeverity(item.severity, Boolean(item.blocking)),
    line: Number(item.line || 1),
    col: Number(item.col || 1),
    message: String(item.message || ""),
    hint: item.hint ? String(item.hint) : undefined,
  }));
  return { active: true, findings };
}

async function runBslAnalyzer(code, includeHints) {
  if (!binaryExists(BSL_ANALYZER_BIN)) {
    return { active: false, findings: [] };
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-bsl-lint-"));
  const filePath = path.join(tempDir, "Module.bsl");
  try {
    fs.writeFileSync(filePath, "\uFEFF" + code, "utf8");
    const args = [
      "analyze",
      "-s", tempDir,
      "--format", "jsonl",
      "--no-extensions",
      "--no-externals",
      "--workers", "1",
    ];
    if (BSL_ANALYZER_CONFIG_ROOT && fs.existsSync(BSL_ANALYZER_CONFIG_ROOT)) {
      args.push("--configuration-root", BSL_ANALYZER_CONFIG_ROOT);
    }
    const { stdout } = await runProcess(BSL_ANALYZER_BIN, args, null, TOOL_TIMEOUT_MS);
    const findings = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      let event;
      try {
        event = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (event.type !== "file" || !Array.isArray(event.diagnostics)) continue;
      for (const diag of event.diagnostics) {
        const codeName = String(diag.code || "BSL");
        if (!BSL_ANALYZER_CONFIG_ROOT && codeName === "QueryToMissingMetadata") {
          continue;
        }
        const severity = normalizeSeverity(diag.severity, false);
        if (!includeHints && severity === "hint") {
          continue;
        }
        findings.push({
          source: "bsl-analyzer",
          rule: codeName,
          severity,
          line: Number(diag.start_line || 0) + 1,
          col: Number(diag.start_column || 0) + 1,
          message: String(diag.message || ""),
        });
      }
    }
    return { active: true, findings };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

const ID_BEFORE = "(?<![А-Яа-яЁёA-Za-z0-9_])";
const ID_AFTER = "(?![А-Яа-яЁёA-Za-z0-9_])";

function wordRegex(pattern, flags = "i") {
  return new RegExp(`${ID_BEFORE}(?:${pattern})${ID_AFTER}`, flags);
}

function runStaticBslChecks(code) {
  const findings = [];
  const lines = code.split(/\r?\n/);
  const hasPrivilegedOn = /УстановитьПривилегированныйРежим\s*\(\s*Истина\s*\)/i.test(code);
  const hasTry = wordRegex("Попытка|Try").test(code);
  const hasExcept = wordRegex("Исключение|Except").test(code);
  const dynamicExecRe = new RegExp(`${ID_BEFORE}(?:Выполнить|Вычислить|Execute|Eval)\\s*\\(`, "i");
  const currentDateRe = new RegExp(`${ID_BEFORE}(?:ТекущаяДата|CurrentDate)\\s*\\(\\s*\\)`, "i");

  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const codePart = rawLine.replace(/\/\/.*$/, "");
    if (!codePart.trim()) return;

    if (dynamicExecRe.test(codePart)) {
      findings.push({
        source: "dsh-static",
        rule: "BSL_DYNAMIC_EXECUTION",
        severity: "error",
        line: lineNo,
        col: 1,
        message: "Запрещено использовать Выполнить()/Вычислить() в прикладном коде 1С.",
      });
    }
    if (/\?\s*\(/.test(codePart)) {
      findings.push({
        source: "dsh-static",
        rule: "BSL_TERNARY_OPERATOR",
        severity: "warning",
        line: lineNo,
        col: codePart.indexOf("?") + 1,
        message: "Избегайте тернарного оператора ?(...): используйте явную конструкцию Если ... Тогда ... Иначе ... КонецЕсли.",
      });
    }
    if (currentDateRe.test(codePart)) {
      findings.push({
        source: "dsh-static",
        rule: "BSL_DEPRECATED_CURRENT_DATE",
        severity: "warning",
        line: lineNo,
        col: 1,
        message: "Используйте ТекущаяДатаСеанса() вместо устаревшей ТекущаяДата().",
      });
    }
  });

  if (hasPrivilegedOn && (!hasTry || !hasExcept)) {
    findings.push({
      source: "dsh-static",
      rule: "BSL_PRIVILEGED_MODE_UNSAFE",
      severity: "error",
      line: 1,
      col: 1,
      message: "УстановитьПривилегированныйРежим(Истина) должен быть обернут в Попытка...Исключение с восстановлением исходного режима.",
    });
  }

  return findings;
}

function stripQueryCommentsAndStrings(query) {
  return query
    .replace(/\/\/[^\r\n]*/g, "")
    .replace(/"([^"]|"")*"/g, '""');
}

function runStaticQueryChecks(query, requireAllowed = true) {
  const findings = [];
  const cleaned = stripQueryCommentsAndStrings(query);
  const lines = cleaned.split(/\r?\n/);
  const selectRe = wordRegex("ВЫБРАТЬ|SELECT");
  const selectAllowedRe = new RegExp(`${ID_BEFORE}(?:ВЫБРАТЬ|SELECT)\\s+(?:РАЗРЕШЕННЫЕ|ALLOWED)${ID_AFTER}`, "i");
  const countStarRe = new RegExp(`${ID_BEFORE}(?:КОЛИЧЕСТВО|COUNT)\\s*\\(\\s*\\*\\s*\\)`, "i");
  const selectStarRe = new RegExp(`${ID_BEFORE}(?:ВЫБРАТЬ|SELECT)${ID_AFTER}[^;\\n]*\\*(?!\\s*\\))`, "i");
  const vtWhereRe = new RegExp(`${ID_BEFORE}(?:ГДЕ|WHERE)${ID_AFTER}[\\s\\S]*\\.(?:СрезПоследних|СрезПервых|Остатки|Обороты|ОстаткиИОбороты)\\s*\\(\\s*\\)`, "i");

  if (requireAllowed && selectRe.test(cleaned)) {
    if (!selectAllowedRe.test(cleaned)) {
      findings.push({
        source: "dsh-query",
        rule: "QUERY_MISSING_ALLOWED",
        severity: "error",
        line: 1,
        col: 1,
        message: "Отсутствует ключевое слово РАЗРЕШЕННЫЕ после ВЫБРАТЬ: запросы должны учитывать RLS.",
      });
    }
  }

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    if (selectStarRe.test(line) && !countStarRe.test(line)) {
      findings.push({
        source: "dsh-query",
        rule: "QUERY_SELECT_STAR",
        severity: "error",
        line: lineNo,
        col: line.indexOf("*") + 1,
        message: "Запрещена выборка всех полей (*): перечислите нужные поля явно.",
      });
    }

    const fnRegex = /([А-Яа-яЁёA-Za-z_][А-Яа-яЁёA-Za-z0-9_]*)\s*\(/g;
    let match;
    while ((match = fnRegex.exec(line)) !== null) {
      const upper = match[1].toUpperCase();
      if (BANNED_QUERY_FUNCTIONS.includes(upper)) {
        findings.push({
          source: "dsh-query",
          rule: "QUERY_BSL_FUNCTION",
          severity: "error",
          line: lineNo,
          col: match.index + 1,
          message: `Функция встроенного языка «${match[1]}()» недоступна в языке запросов 1С.`,
        });
      }
    }
  });

  if (wordRegex("ПОМЕСТИТЬ|INTO").test(cleaned) && vtWhereRe.test(cleaned)) {
    findings.push({
      source: "dsh-query",
      rule: "QUERY_VT_EMPTY_PARAMS",
      severity: "warning",
      line: 1,
      col: 1,
      message: "Передавайте условия отбора в параметры виртуальной таблицы, а не в секцию ГДЕ.",
    });
  }

  return findings;
}

function wrapQueryAsBsl(query) {
  const escapedLines = query.split(/\r?\n/).map((line, index) => {
    const escaped = line.replace(/"/g, '""');
    return index === 0 ? `\tЗапрос.Текст = "${escaped}` : `\t|${escaped}`;
  });
  return [
    "#Область ПроверкаЗапроса",
    "Процедура ПроверитьЗапрос() Экспорт",
    "\tЗапрос = Новый Запрос;",
    `${escapedLines.join("\n")}" ;`,
    "\tЗапрос.Выполнить();",
    "КонецПроцедуры",
    "#КонецОбласти",
  ].join("\n");
}

function deduplicateFindings(findings) {
  const seen = new Set();
  const unique = [];
  for (const finding of findings) {
    const key = `${finding.line}:${finding.rule}:${finding.message.slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(finding);
  }
  return unique;
}

function buildCheckSummary(engines, rawFindings) {
  const findings = deduplicateFindings(rawFindings);
  const errors = findings.filter((item) => item.severity === "error").length;
  const warnings = findings.filter((item) => item.severity === "warning").length;
  const hints = findings.filter((item) => item.severity === "hint").length;
  const status = errors > 0 ? "failed" : warnings > 0 ? "warnings" : "passed";
  return {
    ok: errors === 0,
    status,
    engines,
    counts: {
      total: findings.length,
      errors,
      warnings,
      hints,
    },
    findings,
  };
}

async function handleCheckBslSnippet(args) {
  const code = typeof args?.code === "string" ? args.code : "";
  if (!code.trim()) {
    throw new Error("Параметр code обязателен и должен содержать фрагмент BSL-кода.");
  }
  if (code.length > MAX_CODE_CHARS) {
    throw new Error(`Размер фрагмента превышает предел ${MAX_CODE_CHARS} символов.`);
  }
  const fileName = sanitizeFileName(args?.file_name);
  const includeHints = Boolean(args?.include_hints);

  const engines = ["dsh-static"];
  const allFindings = runStaticBslChecks(code);

  try {
    const lintResult = await runGt1cLint(code, fileName, ["bsl", "query"]);
    if (lintResult.active) {
      engines.push("gt-1c-lint");
      allFindings.push(...lintResult.findings);
    }
  } catch (err) {
    allFindings.push({
      source: "gt-1c-lint",
      rule: "ENGINE_WARNING",
      severity: "warning",
      line: 1,
      col: 1,
      message: `gt-1c-lint недоступен: ${err.message}`,
    });
  }

  try {
    const analyzerResult = await runBslAnalyzer(code, includeHints);
    if (analyzerResult.active) {
      engines.push("bsl-analyzer");
      allFindings.push(...analyzerResult.findings);
    }
  } catch (err) {
    allFindings.push({
      source: "bsl-analyzer",
      rule: "ENGINE_WARNING",
      severity: "warning",
      line: 1,
      col: 1,
      message: `bsl-analyzer недоступен: ${err.message}`,
    });
  }

  return buildCheckSummary(engines, allFindings);
}

async function handleCheck1cQuery(args) {
  const query = typeof args?.query === "string" ? args.query : "";
  if (!query.trim()) {
    throw new Error("Параметр query обязателен и должен содержать текст запроса 1С.");
  }
  if (query.length > MAX_CODE_CHARS) {
    throw new Error(`Размер запроса превышает предел ${MAX_CODE_CHARS} символов.`);
  }
  const requireAllowed = args?.require_allowed !== false;
  const engines = ["dsh-query"];
  const allFindings = runStaticQueryChecks(query, requireAllowed);

  const wrappedCode = wrapQueryAsBsl(query);
  try {
    const lintResult = await runGt1cLint(wrappedCode, "CommonModules/QueryCheck/Ext/Module.bsl", ["query"]);
    if (lintResult.active) {
      engines.push("gt-1c-lint");
      for (const finding of lintResult.findings) {
        allFindings.push({
          ...finding,
          line: Math.max(1, finding.line - 3),
        });
      }
    }
  } catch (err) {
    allFindings.push({
      source: "gt-1c-lint",
      rule: "ENGINE_WARNING",
      severity: "warning",
      line: 1,
      col: 1,
      message: `gt-1c-lint недоступен: ${err.message}`,
    });
  }

  return buildCheckSummary(engines, allFindings);
}

const TOOLS = [
  {
    name: "check_bsl_snippet",
    title: "Проверка фрагмента BSL-кода 1С",
    description: "Проверяет сгенерированный фрагмент кода 1С (BSL) через gt-1c-lint, bsl-analyzer и правила DSH перед выдачей пользователю.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        code: {
          type: "string",
          description: "Исходный текст фрагмента или модуля 1С (BSL).",
        },
        file_name: {
          type: "string",
          description: "Необязательный относительный путь модуля для контекста правил (например CommonModules/MyModule/Ext/Module.bsl).",
        },
        include_hints: {
          type: "boolean",
          description: "Включать ли замечания уровня Hint от bsl-analyzer (по умолчанию false).",
        },
      },
      required: ["code"],
    },
  },
  {
    name: "check_1c_query",
    title: "Проверка текста запроса 1С",
    description: "Проверяет текст запроса 1С на соответствие синтаксису языка запросов, RLS (РАЗРЕШЕННЫЕ) и правилам DSH через gt-1c-lint.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          description: "Текст запроса 1С для проверки.",
        },
        require_allowed: {
          type: "boolean",
          description: "Требовать ключевое слово РАЗРЕШЕННЫЕ после ВЫБРАТЬ (по умолчанию true).",
        },
      },
      required: ["query"],
    },
  },
];

async function handleRpcMessage(req, res, message) {
  const { id, method, params } = message;

  if (method === "server/discover") {
    sendJson(
      res,
      200,
      {
        jsonrpc: "2.0",
        id,
        result: {
          supportedVersions: [MODERN_PROTOCOL, DEFAULT_PROTOCOL],
          capabilities: { tools: { listChanged: false } },
          _meta: {
            "io.modelcontextprotocol/serverInfo": {
              name: "onec-bsl-lint-mcp-bridge",
              version: "1.0.0",
            },
          },
        },
      },
      {
        "MCP-Protocol-Version": MODERN_PROTOCOL,
      },
    );
    return;
  }

  if (method === "initialize") {
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL;
    const sessionId = crypto.randomUUID();
    sessions.set(sessionId, { protocolVersion, createdAt: Date.now() });
    sendJson(
      res,
      200,
      {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: {
            name: "onec-bsl-lint-mcp-bridge",
            version: "1.0.0",
          },
        },
      },
      {
        "MCP-Session-Id": sessionId,
        "MCP-Protocol-Version": protocolVersion,
      },
    );
    return;
  }

  if (method === "notifications/initialized") {
    res.writeHead(202);
    res.end();
    return;
  }

  const sessionId = String(req.headers["mcp-session-id"] || "");
  if (sessionId && !sessions.has(sessionId)) {
    sendJson(res, 404, jsonRpcError(id, -32001, "Unknown MCP session"));
    return;
  }

  if (method === "ping") {
    sendJson(res, 200, { jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    sendJson(res, 200, {
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS },
    });
    return;
  }

  if (method === "tools/call") {
    const toolName = String(params?.name || "");
    const toolArgs = params?.arguments || {};
    try {
      let data;
      if (toolName === "check_bsl_snippet") {
        data = await handleCheckBslSnippet(toolArgs);
      } else if (toolName === "check_1c_query") {
        data = await handleCheck1cQuery(toolArgs);
      } else {
        sendJson(res, 200, jsonRpcError(id, -32601, `Unknown tool: ${toolName}`));
        return;
      }
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false,
        },
      });
    } catch (err) {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: err.message }) }],
          isError: true,
        },
      });
    }
    return;
  }

  sendJson(res, 200, jsonRpcError(id, -32601, `Unsupported method: ${method}`));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds maximum size"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);

  if (req.method === "GET" && url.pathname === "/health") {
    sendJson(res, 200, {
      ok: true,
      service: "onec-bsl-lint-mcp-bridge",
      engines: {
        gt1cLint: binaryExists(GT_1C_LINT_BIN),
        bslAnalyzer: binaryExists(BSL_ANALYZER_BIN),
        staticRules: true,
      },
    });
    return;
  }

  if (url.pathname !== "/mcp") {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  if (!checkAuth(req)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  if (req.method === "DELETE") {
    const sessionId = String(req.headers["mcp-session-id"] || "");
    if (sessionId) sessions.delete(sessionId);
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed" });
    return;
  }

  let message;
  try {
    message = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, jsonRpcError(null, -32700, `Invalid JSON: ${err.message}`));
    return;
  }

  await handleRpcMessage(req, res, message);
});

server.listen(PORT, HOST, () => {
  console.log(JSON.stringify({
    event: "mcp_bsl_lint_bridge_started",
    url: `http://${HOST}:${PORT}/mcp`,
    gt1cLint: binaryExists(GT_1C_LINT_BIN),
    bslAnalyzer: binaryExists(BSL_ANALYZER_BIN),
  }));
});
