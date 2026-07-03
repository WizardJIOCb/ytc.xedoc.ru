import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { LiveChat } from "youtube-chat";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, "public");

loadEnv(path.join(__dirname, ".env"));

const port = Number(process.env.PORT || 5177);
const translationCache = new Map();
const activeStreams = new Map();
const authSessions = new Map();
const pendingOAuthStates = new Map();
const streamIdleTimeoutMs = Number(process.env.STREAM_IDLE_TIMEOUT_MS || 30000);
const unofficialChatIntervalMs = Number(process.env.UNOFFICIAL_CHAT_INTERVAL_MS || 1000);
const sessionCookieName = "autochat_session";
const youtubeOAuthScope = "https://www.googleapis.com/auth/youtube.force-ssl";
const chatMessageMaxLength = 200;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (url.pathname === "/api/config") {
      sendJson(res, {
        hasYouTubeKey: hasConfiguredSecret(process.env.YOUTUBE_API_KEY),
        provider: process.env.TRANSLATE_PROVIDER || "none",
        reader: getReaderMode(),
        hasYouTubeOAuth: hasYouTubeOAuthConfig()
      });
      return;
    }

    if (url.pathname === "/api/auth/youtube/status") {
      await handleYouTubeAuthStatus(req, res);
      return;
    }

    if (url.pathname === "/api/auth/youtube/start") {
      await handleYouTubeAuthStart(url, req, res);
      return;
    }

    if (url.pathname === "/api/auth/youtube/callback") {
      await handleYouTubeAuthCallback(url, req, res);
      return;
    }

    if (url.pathname === "/api/auth/youtube/logout") {
      await handleYouTubeAuthLogout(req, res);
      return;
    }

    if (url.pathname === "/api/chat/send") {
      await handleSendChatMessage(req, res);
      return;
    }

    if (url.pathname === "/api/stream") {
      await handleStream(url, req, res);
      return;
    }

    await serveStatic(url.pathname, res);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) {
      sendJson(res, { error: error.message || "Unexpected error" }, 500);
    } else {
      res.end();
    }
  }
});

server.listen(port, () => {
  console.log(`Autochat is running: http://localhost:${port}`);
});

async function handleStream(url, req, res) {
  const input = url.searchParams.get("video") || "";
  const targetLang = normalizeLang(url.searchParams.get("target") || "ru");
  const sourceLang = normalizeLang(url.searchParams.get("source") || "auto");

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no"
  });

  try {
    if (getReaderMode() !== "unofficial" && !hasConfiguredSecret(process.env.YOUTUBE_API_KEY)) {
      throw new Error("Missing YOUTUBE_API_KEY in .env");
    }

    const videoId = extractYouTubeVideoId(input);
    if (!videoId) {
      throw new Error("Paste a valid YouTube livestream URL or video ID.");
    }

    const stream = getSharedStream(videoId);
    stream.addClient({ req, res, sourceLang, targetLang });
  } catch (error) {
    sse(res, "app-error", { message: readableApiError(error), fatal: true });
    res.end();
  }
}

async function handleYouTubeAuthStatus(req, res) {
  const session = getOrCreateAuthSession(req, res);
  const configured = hasYouTubeOAuthConfig();
  let authorized = configured && Boolean(session.youtubeTokens?.access_token || session.youtubeTokens?.refresh_token);

  if (configured && authorized) {
    try {
      await getYouTubeAccessToken(session);
    } catch {
      authorized = false;
    }
  }

  sendJson(res, {
    configured,
    authorized,
    scope: youtubeOAuthScope
  });
}

async function handleYouTubeAuthStart(url, req, res) {
  if (!hasYouTubeOAuthConfig()) {
    sendJson(res, { error: "YouTube OAuth is not configured on this server." }, 400);
    return;
  }

  const session = getOrCreateAuthSession(req, res);
  const state = crypto.randomBytes(24).toString("base64url");
  const returnTo = safeReturnPath(url.searchParams.get("returnTo") || "/");
  pendingOAuthStates.set(state, {
    sessionId: session.id,
    returnTo,
    createdAt: Date.now()
  });
  cleanupPendingOAuthStates();

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", process.env.YOUTUBE_OAUTH_CLIENT_ID);
  authUrl.searchParams.set("redirect_uri", getYouTubeOAuthRedirectUri(req));
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", youtubeOAuthScope);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("include_granted_scopes", "true");
  authUrl.searchParams.set("prompt", "consent");
  authUrl.searchParams.set("state", state);

  redirect(res, authUrl.toString());
}

async function handleYouTubeAuthCallback(url, req, res) {
  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const pending = pendingOAuthStates.get(state);
  pendingOAuthStates.delete(state);

  if (!code || !pending) {
    redirect(res, "/?youtubeAuth=error");
    return;
  }

  const session = getOrCreateAuthSession(req, res, pending.sessionId);
  try {
    const tokens = await exchangeYouTubeOAuthCode(code, getYouTubeOAuthRedirectUri(req));
    session.youtubeTokens = normalizeOAuthTokens(tokens, session.youtubeTokens);
    redirect(res, withQueryFlag(pending.returnTo, "youtubeAuth", "ok"));
  } catch (error) {
    console.error("YouTube OAuth callback failed:", error);
    redirect(res, withQueryFlag(pending.returnTo, "youtubeAuth", "error"));
  }
}

async function handleYouTubeAuthLogout(req, res) {
  if (req.method !== "POST") {
    sendJson(res, { error: "Method not allowed" }, 405);
    return;
  }

  const session = getOrCreateAuthSession(req, res);
  session.youtubeTokens = undefined;
  sendJson(res, { ok: true });
}

async function handleSendChatMessage(req, res) {
  if (req.method !== "POST") {
    sendJson(res, { error: "Method not allowed" }, 405);
    return;
  }
  if (!hasYouTubeOAuthConfig()) {
    sendJson(res, { error: "YouTube OAuth is not configured on this server." }, 400);
    return;
  }

  try {
    const session = getOrCreateAuthSession(req, res);
    const accessToken = await getYouTubeAccessToken(session);
    const body = await readJsonBody(req);
    const text = String(body.text || "").trim();
    const videoId = extractYouTubeVideoId(String(body.video || ""));

    if (!videoId) {
      throw new Error("Start a valid livestream before sending a chat message.");
    }
    if (!text) {
      throw new Error("Type a message first.");
    }
    if (text.length > chatMessageMaxLength) {
      throw new Error(`YouTube chat messages are limited to ${chatMessageMaxLength} characters here.`);
    }

    const stream = activeStreams.get(videoId);
    const liveChatId = await getWritableLiveChatId(videoId, stream, accessToken);
    const inserted = await insertLiveChatMessage(liveChatId, text, accessToken);
    stream?.injectLiveChatMessage(inserted);

    sendJson(res, {
      ok: true,
      messageId: inserted.id || "",
      message: normalizeLiveChatMessage(inserted)
    });
  } catch (error) {
    sendJson(res, { error: readableApiError(error) }, error.status || 400);
  }
}

function getSharedStream(videoId) {
  let stream = activeStreams.get(videoId);
  if (!stream) {
    stream = new SharedChatStream(videoId);
    activeStreams.set(videoId, stream);
  }
  return stream;
}

class SharedChatStream {
  constructor(videoId) {
    this.videoId = videoId;
    this.youtube = new YouTubeClient(process.env.YOUTUBE_API_KEY);
    this.clients = new Set();
    this.history = [];
    this.sentIds = new Set();
    this.status = { message: "Resolving livestream chat..." };
    this.meta = undefined;
    this.fatalError = undefined;
    this.running = false;
    this.closed = false;
    this.idleTimer = undefined;
    this.nextPageToken = undefined;
    this.waitMs = 3000;
    this.reader = getReaderMode();
    this.unofficialChat = undefined;
  }

  addClient(client) {
    this.clients.add(client);
    clearTimeout(this.idleTimer);

    reqKeepAlive(client.res);
    sse(client.res, "status", this.status);
    this.broadcastViewerCount();
    if (this.meta) {
      this.sendMeta(client);
      this.sendHistory(client);
    }
    if (this.fatalError) {
      sse(client.res, "app-error", { message: this.fatalError, fatal: true });
      client.res.end();
      this.clients.delete(client);
      this.broadcastViewerCount();
      return;
    }

    client.req.on("close", () => {
      client.closed = true;
      const removed = this.clients.delete(client);
      if (removed) {
        this.broadcastViewerCount();
      }
      if (this.clients.size === 0) {
        this.scheduleIdleStop();
      }
    });

    this.start();
  }

  start() {
    if (this.running || this.closed) return;
    this.running = true;
    this.run().catch((error) => {
      this.sendFatal(error);
    });
  }

  async run() {
    try {
      if (this.reader === "unofficial") {
        await this.runUnofficial();
        return;
      }

      try {
        await this.runOfficial();
      } catch (error) {
        if (this.reader === "auto" && isQuotaError(error)) {
          this.status = {
            message: "YouTube Data API quota is exhausted. Switching to unofficial chat reader..."
          };
          this.broadcast("status", this.status);
          await this.runUnofficial();
          return;
        }
        throw error;
      }
    } catch (error) {
      this.sendFatal(error);
    } finally {
      this.running = false;
      if (this.clients.size === 0 || this.closed || this.fatalError) {
        activeStreams.delete(this.videoId);
      }
    }
  }

  async runOfficial() {
      const live = await this.youtube.getLiveChat(this.videoId);
      this.meta = {
        videoId: this.videoId,
        title: live.title,
        channelTitle: live.channelTitle,
        liveChatId: live.liveChatId,
        provider: process.env.TRANSLATE_PROVIDER || "none",
        reader: "api"
      };
      this.broadcastMeta();

      while (!this.closed) {
        if (this.clients.size === 0) {
          await sleep(1000, this);
          continue;
        }

        try {
          const page = await this.youtube.listLiveChatMessages(this.meta.liveChatId, this.nextPageToken);
          this.nextPageToken = page.nextPageToken || this.nextPageToken;
          this.waitMs = Math.max(Number(page.pollingIntervalMillis || this.waitMs), 1500);

          for (const item of page.items || []) {
            if (!item?.id || this.sentIds.has(item.id)) continue;
            this.sentIds.add(item.id);

            const message = normalizeLiveChatMessage(item);
            if (!message.text) continue;

            this.pushHistory(message);
            this.broadcastMessage(message);
          }

          if (page.offlineAt) {
            this.status = { message: "Livestream chat is offline.", offlineAt: page.offlineAt };
            this.broadcast("status", this.status);
            this.endClients();
            this.close();
            break;
          }
        } catch (error) {
          const message = readableApiError(error);
          if (isQuotaError(error)) {
            throw error;
          }
          this.broadcast("app-error", { message });
          this.waitMs = Math.max(this.waitMs, 5000);
        }

        await sleep(this.waitMs, this);
      }
  }

  async runUnofficial() {
    this.meta = {
      videoId: this.videoId,
      title: `YouTube live ${this.videoId}`,
      channelTitle: "YouTube",
      liveChatId: `unofficial:${this.videoId}`,
      provider: process.env.TRANSLATE_PROVIDER || "none",
      reader: "unofficial"
    };
    this.broadcastMeta();

    await new Promise((resolve, reject) => {
      if (this.closed) {
        resolve();
        return;
      }

      const liveChat = new LiveChat({ liveId: this.videoId }, unofficialChatIntervalMs);
      this.unofficialChat = liveChat;

      liveChat.on("start", (liveId) => {
        this.meta = {
          ...this.meta,
          videoId: liveId || this.videoId
        };
        this.status = { message: "Connected through unofficial YouTube chat reader." };
        this.broadcast("status", this.status);
        this.broadcastMeta();
      });

      liveChat.on("chat", (chatItem) => {
        const message = normalizeUnofficialChatMessage(chatItem);
        if (!message.text || this.sentIds.has(message.id)) return;
        this.sentIds.add(message.id);
        this.pushHistory(message);
        this.broadcastMessage(message);
      });

      liveChat.on("end", (reason) => {
        this.status = { message: reason || "Unofficial chat reader stopped." };
        this.broadcast("status", this.status);
        this.endClients();
        this.close();
        resolve();
      });

      liveChat.on("error", (error) => {
        const message = error?.message || String(error || "Unofficial chat reader failed.");
        if (this.closed) {
          resolve();
          return;
        }
        reject(new Error(`Unofficial chat reader failed: ${message}`));
      });

      liveChat.start().then((ok) => {
        if (!ok && !this.closed) {
          reject(new Error("Unofficial chat reader could not start. The stream may be offline, ended, or chat is disabled."));
        }
      }).catch(reject);
    });
  }

  scheduleIdleStop() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.clients.size === 0) {
        this.close();
      }
    }, streamIdleTimeoutMs);
  }

  close() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    if (this.unofficialChat) {
      const chat = this.unofficialChat;
      this.unofficialChat = undefined;
      chat.stop("Stream closed");
    }
    activeStreams.delete(this.videoId);
  }

  sendFatal(error) {
    const message = readableApiError(error);
    this.fatalError = message;
    this.broadcast("app-error", { message, fatal: true });
    for (const client of this.clients) {
      client.closed = true;
      client.res.end();
    }
    this.clients.clear();
    this.close();
  }

  endClients() {
    for (const client of this.clients) {
      client.closed = true;
      client.res.end();
    }
    this.clients.clear();
  }

  broadcast(event, data) {
    for (const client of this.clients) {
      if (!client.closed) {
        sse(client.res, event, data);
      }
    }
  }

  broadcastMeta() {
    for (const client of this.clients) {
      this.sendMeta(client);
    }
  }

  broadcastViewerCount() {
    this.broadcast("viewer-count", {
      videoId: this.videoId,
      serviceViewerCount: this.clients.size
    });
  }

  sendMeta(client) {
    sse(client.res, "meta", {
      ...this.meta,
      targetLang: client.targetLang,
      serviceViewerCount: this.clients.size
    });
  }

  pushHistory(message) {
    this.history.push(message);
    if (this.history.length > 200) {
      this.history.shift();
    }
  }

  sendHistory(client) {
    for (const message of this.history) {
      this.sendTranslatedMessage(client, message);
    }
  }

  broadcastMessage(message) {
    for (const client of this.clients) {
      this.sendTranslatedMessage(client, message);
    }
  }

  injectLiveChatMessage(item) {
    if (!item?.id || this.sentIds.has(item.id)) return;
    this.sentIds.add(item.id);

    const message = normalizeLiveChatMessage(item);
    if (!message.text) return;

    this.pushHistory(message);
    this.broadcastMessage(message);
  }

  async sendTranslatedMessage(client, message) {
    if (client.closed) return;

    let translatedText = message.text;
    let translationError = "";
    try {
      translatedText = await translateText(message.text, {
        sourceLang: client.sourceLang,
        targetLang: client.targetLang
      });
    } catch (error) {
      translationError = readableApiError(error);
    }

    if (!client.closed) {
      sse(client.res, "message", {
        ...message,
        translatedText,
        translationError,
        targetLang: client.targetLang
      });
    }
  }
}

function reqKeepAlive(res) {
  res.write(": connected\n\n");
}

function isQuotaError(error) {
  const googleError = error?.details?.error;
  const googleDetails = googleError?.details || [];
  const errorInfo = googleDetails.find((item) => item["@type"] === "type.googleapis.com/google.rpc.ErrorInfo");
  const reason = errorInfo?.reason || googleError?.errors?.[0]?.reason || "";
  return reason === "quotaExceeded" || reason === "dailyLimitExceeded";
}

class YouTubeClient {
  constructor(apiKey) {
    this.apiKey = apiKey || "";
  }

  async getLiveChat(videoId) {
    const url = new URL("https://www.googleapis.com/youtube/v3/videos");
    url.searchParams.set("part", "snippet,liveStreamingDetails");
    url.searchParams.set("id", videoId);
    url.searchParams.set("key", this.apiKey);

    const data = await fetchJson(url);
    const video = data.items?.[0];
    if (!video) {
      throw new Error("YouTube video was not found.");
    }

    const liveChatId = video.liveStreamingDetails?.activeLiveChatId;
    if (!liveChatId) {
      const status = video.snippet?.liveBroadcastContent;
      if (status === "upcoming") {
        throw new Error("This livestream has not started yet.");
      }
      throw new Error("No active live chat found. The stream may be offline, ended, or chat is disabled.");
    }

    return {
      liveChatId,
      title: video.snippet?.title || "Untitled livestream",
      channelTitle: video.snippet?.channelTitle || "Unknown channel"
    };
  }

  async listLiveChatMessages(liveChatId, pageToken) {
    const url = new URL("https://www.googleapis.com/youtube/v3/liveChat/messages");
    url.searchParams.set("liveChatId", liveChatId);
    url.searchParams.set("part", "id,snippet,authorDetails");
    url.searchParams.set("maxResults", "200");
    url.searchParams.set("profileImageSize", "88");
    url.searchParams.set("key", this.apiKey);
    if (pageToken) {
      url.searchParams.set("pageToken", pageToken);
    }

    return fetchJson(url);
  }
}

async function getWritableLiveChatId(videoId, stream, accessToken) {
  const activeLiveChatId = stream?.meta?.liveChatId || "";
  if (activeLiveChatId && !activeLiveChatId.startsWith("unofficial:")) {
    return activeLiveChatId;
  }

  const live = await getLiveChatWithOAuth(videoId, accessToken);
  return live.liveChatId;
}

async function getLiveChatWithOAuth(videoId, accessToken) {
  const url = new URL("https://www.googleapis.com/youtube/v3/videos");
  url.searchParams.set("part", "snippet,liveStreamingDetails");
  url.searchParams.set("id", videoId);

  const data = await fetchJson(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });
  const video = data.items?.[0];
  if (!video) {
    throw new Error("YouTube video was not found.");
  }

  const liveChatId = video.liveStreamingDetails?.activeLiveChatId;
  if (!liveChatId) {
    throw new Error("No active live chat found. The stream may be offline, ended, or chat is disabled.");
  }

  return {
    liveChatId,
    title: video.snippet?.title || "Untitled livestream",
    channelTitle: video.snippet?.channelTitle || "Unknown channel"
  };
}

async function insertLiveChatMessage(liveChatId, text, accessToken) {
  const url = new URL("https://www.googleapis.com/youtube/v3/liveChat/messages");
  url.searchParams.set("part", "snippet");

  return fetchJson(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      snippet: {
        liveChatId,
        type: "textMessageEvent",
        textMessageDetails: {
          messageText: text
        }
      }
    })
  });
}

async function translateText(text, options) {
  const provider = (process.env.TRANSLATE_PROVIDER || "none").toLowerCase();
  if (!text || provider === "none") return text;

  const key = `${provider}:${options.sourceLang}:${options.targetLang}:${text}`;
  if (translationCache.has(key)) {
    return translationCache.get(key);
  }

  let translated;
  if (provider === "libretranslate") {
    translated = await translateWithLibreTranslate(text, options);
  } else if (provider === "google-free") {
    translated = await translateWithGoogleFree(text, options);
  } else if (provider === "openai") {
    translated = await translateWithOpenAI(text, options);
  } else if (provider === "google") {
    translated = await translateWithGoogle(text, options);
  } else {
    translated = text;
  }

  const clean = translated?.trim() || text;
  translationCache.set(key, clean);
  if (translationCache.size > 2000) {
    const firstKey = translationCache.keys().next().value;
    translationCache.delete(firstKey);
  }
  return clean;
}

async function translateWithLibreTranslate(text, { sourceLang, targetLang }) {
  const baseUrl = process.env.LIBRETRANSLATE_URL || "http://localhost:5000";
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/translate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      q: text,
      source: sourceLang === "auto" ? "auto" : sourceLang,
      target: targetLang,
      format: "text",
      api_key: process.env.LIBRETRANSLATE_API_KEY || undefined
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `LibreTranslate failed with HTTP ${response.status}`);
  }
  return data.translatedText;
}

async function translateWithGoogleFree(text, { sourceLang, targetLang }) {
  const url = new URL("https://translate.googleapis.com/translate_a/single");
  url.searchParams.set("client", "gtx");
  url.searchParams.set("sl", sourceLang === "auto" ? "auto" : sourceLang);
  url.searchParams.set("tl", targetLang);
  url.searchParams.set("dt", "t");
  url.searchParams.set("q", text);

  const response = await fetch(url, {
    headers: {
      "User-Agent": "autochat-local/0.1"
    }
  });
  const data = await response.json().catch(() => undefined);
  if (!response.ok) {
    throw new Error(`Google free translate failed with HTTP ${response.status}`);
  }
  if (!Array.isArray(data?.[0])) {
    throw new Error("Google free translate returned an unexpected response.");
  }
  return data[0].map((chunk) => chunk?.[0] || "").join("");
}

async function translateWithOpenAI(text, { targetLang }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Missing OPENAI_API_KEY in .env");

  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: process.env.OPENAI_MODEL || "gpt-4.1-mini",
      instructions: `Translate chat messages into ${targetLang}. Preserve names, emoji, URLs, and tone. Return only the translation.`,
      input: text
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error?.message || `OpenAI translation failed with HTTP ${response.status}`);
  }
  return data.output_text;
}

async function translateWithGoogle(text, { sourceLang, targetLang }) {
  const apiKey = process.env.GOOGLE_TRANSLATE_API_KEY;
  if (!apiKey) throw new Error("Missing GOOGLE_TRANSLATE_API_KEY in .env");

  const url = new URL("https://translation.googleapis.com/language/translate/v2");
  url.searchParams.set("key", apiKey);

  const body = {
    q: text,
    target: targetLang,
    format: "text"
  };
  if (sourceLang !== "auto") {
    body.source = sourceLang;
  }

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error?.message || `Google Translate failed with HTTP ${response.status}`);
  }
  return data.data?.translations?.[0]?.translatedText;
}

async function fetchJson(url, init) {
  const response = await fetch(url, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.error?.message || data.error_description || `HTTP ${response.status}`;
    const reason = data.error?.errors?.[0]?.reason;
    const error = new Error(reason ? `${message} (${reason})` : message);
    error.status = response.status;
    error.details = data;
    throw error;
  }
  return data;
}

function hasYouTubeOAuthConfig() {
  return (
    hasConfiguredSecret(process.env.YOUTUBE_OAUTH_CLIENT_ID) &&
    hasConfiguredSecret(process.env.YOUTUBE_OAUTH_CLIENT_SECRET)
  );
}

function getOrCreateAuthSession(req, res, forcedSessionId) {
  const cookies = parseCookies(req.headers.cookie || "");
  const cookieSessionId = cookies[sessionCookieName] || "";
  const sessionId = isSafeSessionId(forcedSessionId)
    ? forcedSessionId
    : isSafeSessionId(cookieSessionId)
      ? cookieSessionId
      : crypto.randomBytes(24).toString("base64url");

  let session = authSessions.get(sessionId);
  if (!session) {
    session = { id: sessionId, createdAt: Date.now() };
    authSessions.set(sessionId, session);
  }
  session.lastSeenAt = Date.now();
  setSessionCookie(req, res, sessionId);
  cleanupAuthSessions();
  return session;
}

function parseCookies(header) {
  const cookies = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name) continue;
    cookies[name] = decodeURIComponent(value);
  }
  return cookies;
}

function setSessionCookie(req, res, sessionId) {
  const parts = [
    `${sessionCookieName}=${encodeURIComponent(sessionId)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=2592000"
  ];
  if (isHttpsRequest(req)) {
    parts.push("Secure");
  }
  res.setHeader("Set-Cookie", parts.join("; "));
}

function isHttpsRequest(req) {
  return req.headers["x-forwarded-proto"] === "https" || Boolean(req.socket.encrypted);
}

function isSafeSessionId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{24,128}$/.test(value);
}

function cleanupAuthSessions() {
  const maxAge = 30 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  for (const [id, session] of authSessions) {
    if (now - (session.lastSeenAt || session.createdAt || 0) > maxAge) {
      authSessions.delete(id);
    }
  }
}

function cleanupPendingOAuthStates() {
  const maxAge = 10 * 60 * 1000;
  const now = Date.now();
  for (const [state, pending] of pendingOAuthStates) {
    if (now - pending.createdAt > maxAge) {
      pendingOAuthStates.delete(state);
    }
  }
}

function getYouTubeOAuthRedirectUri(req) {
  if (process.env.YOUTUBE_OAUTH_REDIRECT_URI) {
    return process.env.YOUTUBE_OAUTH_REDIRECT_URI;
  }
  const protocol = isHttpsRequest(req) ? "https" : "http";
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${port}`;
  return `${protocol}://${host}/api/auth/youtube/callback`;
}

async function exchangeYouTubeOAuthCode(code, redirectUri) {
  return fetchOAuthToken({
    code,
    client_id: process.env.YOUTUBE_OAUTH_CLIENT_ID,
    client_secret: process.env.YOUTUBE_OAUTH_CLIENT_SECRET,
    redirect_uri: redirectUri,
    grant_type: "authorization_code"
  });
}

async function refreshYouTubeOAuthToken(refreshToken) {
  return fetchOAuthToken({
    refresh_token: refreshToken,
    client_id: process.env.YOUTUBE_OAUTH_CLIENT_ID,
    client_secret: process.env.YOUTUBE_OAUTH_CLIENT_SECRET,
    grant_type: "refresh_token"
  });
}

async function fetchOAuthToken(params) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error_description || data.error || `OAuth token request failed with HTTP ${response.status}`);
  }
  return data;
}

function normalizeOAuthTokens(tokens, previous) {
  const expiresIn = Number(tokens.expires_in || 3600);
  return {
    access_token: tokens.access_token || previous?.access_token || "",
    refresh_token: tokens.refresh_token || previous?.refresh_token || "",
    expires_at: Date.now() + Math.max(expiresIn - 60, 60) * 1000,
    scope: tokens.scope || previous?.scope || "",
    token_type: tokens.token_type || previous?.token_type || "Bearer"
  };
}

async function getYouTubeAccessToken(session) {
  const tokens = session.youtubeTokens;
  if (!tokens?.access_token && !tokens?.refresh_token) {
    const error = new Error("Connect your YouTube account first.");
    error.status = 401;
    throw error;
  }

  if (tokens.access_token && Date.now() < Number(tokens.expires_at || 0)) {
    return tokens.access_token;
  }
  if (!tokens.refresh_token) {
    session.youtubeTokens = undefined;
    const error = new Error("YouTube authorization expired. Connect YouTube again.");
    error.status = 401;
    throw error;
  }

  const refreshed = await refreshYouTubeOAuthToken(tokens.refresh_token);
  session.youtubeTokens = normalizeOAuthTokens(refreshed, tokens);
  return session.youtubeTokens.access_token;
}

async function readJsonBody(req, maxBytes = 8192) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (Buffer.byteLength(body) > maxBytes) {
      throw new Error("Request body is too large.");
    }
  }
  if (!body) return {};
  return JSON.parse(body);
}

function safeReturnPath(value) {
  if (!value || !value.startsWith("/") || value.startsWith("//")) return "/";
  return value;
}

function withQueryFlag(pathname, name, value) {
  const url = new URL(pathname, "http://localhost");
  url.searchParams.set(name, value);
  return `${url.pathname}${url.search}${url.hash}`;
}

function normalizeLiveChatMessage(item) {
  const snippet = item.snippet || {};
  const author = item.authorDetails || {};
  const text = snippet.textMessageDetails?.messageText || snippet.displayMessage || "";

  return {
    id: item.id,
    type: snippet.type || "unknown",
    publishedAt: snippet.publishedAt || new Date().toISOString(),
    authorName: author.displayName || (snippet.authorChannelId ? "You" : "Unknown"),
    authorPhoto: author.profileImageUrl || "",
    authorChannelUrl: author.channelUrl || "",
    isOwner: Boolean(author.isChatOwner),
    isModerator: Boolean(author.isChatModerator),
    isSponsor: Boolean(author.isChatSponsor),
    text
  };
}

function normalizeUnofficialChatMessage(item) {
  const author = item.author || {};
  const timestamp =
    item.timestamp instanceof Date
      ? item.timestamp.toISOString()
      : new Date(item.timestamp || Date.now()).toISOString();
  const text = (item.message || [])
    .map((part) => {
      if (typeof part?.text === "string") return part.text;
      if (typeof part?.emojiText === "string") return part.emojiText;
      if (typeof part?.alt === "string") return part.alt;
      return "";
    })
    .join("")
    .trim();

  return {
    id: item.id || `${author.channelId || "anon"}:${timestamp}:${text}`,
    type: item.superchat ? "superChatEvent" : "textMessageEvent",
    publishedAt: timestamp,
    authorName: author.name || "Unknown",
    authorPhoto: author.thumbnail?.url || "",
    authorChannelUrl: author.channelId ? `https://www.youtube.com/channel/${author.channelId}` : "",
    isOwner: Boolean(item.isOwner),
    isModerator: Boolean(item.isModerator),
    isSponsor: Boolean(item.isMembership),
    text
  };
}

function extractYouTubeVideoId(input) {
  const value = input.trim();
  if (!value) return "";
  if (/^[a-zA-Z0-9_-]{11}$/.test(value)) return value;

  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^www\./, "");

    if (host === "youtu.be") {
      return url.pathname.split("/").filter(Boolean)[0] || "";
    }

    if (host.endsWith("youtube.com")) {
      if (url.searchParams.get("v")) return url.searchParams.get("v");
      const parts = url.pathname.split("/").filter(Boolean);
      const knownPrefixes = new Set(["live", "shorts", "embed"]);
      if (knownPrefixes.has(parts[0]) && parts[1]) return parts[1];
    }
  } catch {
    const match = value.match(/(?:v=|youtu\.be\/|live\/|embed\/|shorts\/)([a-zA-Z0-9_-]{11})/);
    return match?.[1] || "";
  }

  return "";
}

async function serveStatic(requestPath, res) {
  const safePath = requestPath === "/" ? "/index.html" : requestPath;
  const decodedPath = decodeURIComponent(safePath);
  const filePath = path.normalize(path.join(publicDir, decodedPath));

  if (!filePath.startsWith(publicDir)) {
    sendJson(res, { error: "Forbidden" }, 403);
    return;
  }

  let file;
  try {
    file = await fs.promises.readFile(filePath);
  } catch {
    sendJson(res, { error: "Not found" }, 404);
    return;
  }

  res.writeHead(200, {
    "Content-Type": contentType(filePath),
    "Cache-Control": "no-cache"
  });
  res.end(file);
}

function sendJson(res, data, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function redirect(res, location, status = 302) {
  res.writeHead(status, { Location: location });
  res.end();
}

function sse(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sleep(ms, state) {
  return new Promise((resolve) => {
    const timeout = setTimeout(resolve, ms);
    if (state.closed) {
      clearTimeout(timeout);
      resolve();
    }
  });
}

function loadEnv(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const index = trimmed.indexOf("=");
    if (index === -1) continue;

    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function normalizeLang(lang) {
  return String(lang || "").trim().toLowerCase().replace("_", "-") || "auto";
}

function getReaderMode() {
  const mode = String(process.env.YOUTUBE_READER || "auto").trim().toLowerCase();
  return ["api", "unofficial", "auto"].includes(mode) ? mode : "auto";
}

function hasConfiguredSecret(value) {
  const clean = String(value || "").trim();
  return Boolean(clean && clean !== "replace_me" && !clean.startsWith("your_"));
}

function readableApiError(error) {
  if (!error) return "Unknown error";
  const message = error.message || String(error);
  const googleError = error.details?.error;
  const googleDetails = googleError?.details || [];
  const errorInfo = googleDetails.find((item) => item["@type"] === "type.googleapis.com/google.rpc.ErrorInfo");
  const reason = errorInfo?.reason || googleError?.errors?.[0]?.reason || "";
  const activationUrl = errorInfo?.metadata?.activationUrl;

  if (reason === "SERVICE_DISABLED" || reason === "accessNotConfigured") {
    const linkText = activationUrl ? ` Enable it here: ${activationUrl}` : "";
    return `YouTube Data API v3 is disabled for this Google Cloud project.${linkText} After enabling it, wait a few minutes and restart this app.`;
  }
  if (reason === "API_KEY_SERVICE_BLOCKED") {
    return "This API key is blocking YouTube Data API v3 methods. In Google Cloud Console, open Credentials -> this API key -> API restrictions, then either select 'Don't restrict key' or add 'YouTube Data API v3' to the allowed APIs and save.";
  }
  if (message.includes("Requests to this API") && message.includes("are blocked")) {
    return "This API key blocks YouTube Data API v3. In Google Cloud Console, open the API key restrictions and allow YouTube Data API v3, or temporarily set API restrictions to unrestricted.";
  }
  if (reason === "quotaExceeded" || reason === "dailyLimitExceeded") {
    return "The YouTube Data API quota for this Google Cloud project is exhausted. Wait for the daily quota reset or use another project/key.";
  }
  if (error.status === 403) {
    return `${message}. This is a Google Cloud API/key permission problem, not a chat translation problem.`;
  }
  return message;
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml"
  }[ext] || "application/octet-stream";
}
