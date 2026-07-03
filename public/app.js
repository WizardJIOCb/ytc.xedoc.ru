const form = document.querySelector("#chatForm");
const videoInput = document.querySelector("#videoInput");
const targetLang = document.querySelector("#targetLang");
const sourceLang = document.querySelector("#sourceLang");
const startButton = document.querySelector("#startButton");
const stopButton = document.querySelector("#stopButton");
const clearButton = document.querySelector("#clearButton");
const feed = document.querySelector("#messageFeed");
const statusDot = document.querySelector("#statusDot");
const statusText = document.querySelector("#statusText");
const streamTitle = document.querySelector("#streamTitle");
const channelTitle = document.querySelector("#channelTitle");
const videoPanel = document.querySelector("#videoPanel");
const videoTitle = document.querySelector("#videoTitle");
const videoToggleButton = document.querySelector("#videoToggleButton");
const videoFrame = document.querySelector("#videoFrame");
const viewerCountBadges = document.querySelectorAll(".viewer-count");
const app = document.querySelector(".app");
const chatComposer = document.querySelector("#chatComposer");
const youtubeAuthDot = document.querySelector("#youtubeAuthDot");
const youtubeAuthText = document.querySelector("#youtubeAuthText");
const youtubeAuthButton = document.querySelector("#youtubeAuthButton");
const youtubeLogoutButton = document.querySelector("#youtubeLogoutButton");
const chatComposerForm = document.querySelector("#chatComposerForm");
const chatMessageInput = document.querySelector("#chatMessageInput");
const sendChatButton = document.querySelector("#sendChatButton");

let events;
let hasYouTubeKey = false;
let shouldAutoStart = false;
let currentPlayerVideoId = "";
let youtubeAuth = { configured: false, authorized: false };
let isSendingChatMessage = false;

const initialParams = new URLSearchParams(window.location.search);
const initialUrl = initialParams.get("url")?.trim();
if (initialUrl) {
  videoInput.value = initialUrl;
  shouldAutoStart = true;
}

fetch("/api/config")
  .then((response) => response.json())
  .then((config) => {
    hasYouTubeKey = Boolean(config.hasYouTubeKey);
    if (!config.hasYouTubeKey) {
      setStatus("error", "Add YOUTUBE_API_KEY to .env, then restart the server.");
    } else {
      setStatus("idle", `Ready. Translation provider: ${config.provider}`);
      if (shouldAutoStart) {
        shouldAutoStart = false;
        startStream();
      }
    }
  })
  .catch(() => setStatus("error", "Could not read server config."));

readOAuthCallbackStatus();
loadYouTubeAuthStatus();

form.addEventListener("submit", (event) => {
  event.preventDefault();
  startStream();
});

stopButton.addEventListener("click", stopStream);
clearButton.addEventListener("click", () => {
  feed.replaceChildren();
});
videoToggleButton.addEventListener("click", () => {
  setVideoCollapsed(!videoPanel.classList.contains("is-collapsed"));
});
youtubeAuthButton.addEventListener("click", () => {
  const returnTo = `${window.location.pathname}${window.location.search}`;
  window.location.href = `/api/auth/youtube/start?returnTo=${encodeURIComponent(returnTo)}`;
});
youtubeLogoutButton.addEventListener("click", async () => {
  youtubeLogoutButton.disabled = true;
  try {
    await fetchJson("/api/auth/youtube/logout", { method: "POST" });
    youtubeAuth = { configured: youtubeAuth.configured, authorized: false };
    setYouTubeAuthStatus("idle", "YouTube disconnected.");
  } catch (error) {
    setYouTubeAuthStatus("error", error.message);
  } finally {
    youtubeLogoutButton.disabled = false;
    updateChatComposerState();
  }
});
chatComposerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  await sendChatMessage();
});
chatMessageInput.addEventListener("input", updateChatComposerState);

function startStream() {
  if (!hasYouTubeKey) {
    setStatus("error", "Add a real YOUTUBE_API_KEY to .env, then restart the server.");
    return;
  }

  stopStream();

  const params = new URLSearchParams({
    video: videoInput.value.trim(),
    target: targetLang.value,
    source: sourceLang.value
  });

  events = new EventSource(`/api/stream?${params.toString()}`);
  startButton.disabled = true;
  stopButton.disabled = false;
  setStatus("waiting", "Connecting...");

  events.addEventListener("meta", (event) => {
    const data = JSON.parse(event.data);
    streamTitle.textContent = data.title;
    channelTitle.textContent = data.channelTitle;
    setVideoPlayer(data.videoId, data.title);
    updateServiceViewerCount(data.serviceViewerCount);
    setStatus("live", `Connected. Translating to ${data.targetLang}.`);
  });

  events.addEventListener("status", (event) => {
    const data = JSON.parse(event.data);
    setStatus("waiting", data.message);
  });

  events.addEventListener("viewer-count", (event) => {
    const data = JSON.parse(event.data);
    updateServiceViewerCount(data.serviceViewerCount);
  });

  events.addEventListener("message", (event) => {
    const data = JSON.parse(event.data);
    addMessage(data);
  });

  events.addEventListener("app-error", (event) => {
    if (event.data) {
      const data = JSON.parse(event.data);
      setStatus("error", data.message);
      if (data.fatal) {
        stopStream("error");
      }
    }
  });

  events.addEventListener("error", () => {
    if (events?.readyState === EventSource.CLOSED) {
      clearVideoPlayer();
      clearServiceViewerCount();
      setStatus("idle", "Disconnected.");
      startButton.disabled = false;
      stopButton.disabled = true;
    } else {
      setStatus("waiting", "Reconnecting...");
    }
  });
}

function stopStream(statusKind = "idle") {
  if (events) {
    events.close();
    events = undefined;
  }
  clearVideoPlayer();
  clearServiceViewerCount();
  startButton.disabled = false;
  stopButton.disabled = true;
  if (statusKind === "idle") {
    setStatus("idle", "Stopped");
  }
}

function setVideoPlayer(videoId, title) {
  const cleanVideoId = String(videoId || "").trim();
  if (!cleanVideoId) return;

  const isSameVideo = cleanVideoId === currentPlayerVideoId;
  currentPlayerVideoId = cleanVideoId;
  videoTitle.textContent = title || `YouTube live ${cleanVideoId}`;
  videoPanel.classList.add("has-video");
  if (!isSameVideo && !videoPanel.classList.contains("is-collapsed")) {
    videoFrame.src = buildVideoEmbedUrl(cleanVideoId);
  }
  updateChatComposerState();
  if (youtubeAuth.authorized) {
    setYouTubeAuthStatus("live", "YouTube connected. Ready to send.");
  }
}

function clearVideoPlayer() {
  currentPlayerVideoId = "";
  videoTitle.textContent = "Waiting for a livestream";
  videoPanel.classList.remove("has-video");
  videoFrame.removeAttribute("src");
  updateChatComposerState();
  if (youtubeAuth.authorized) {
    setYouTubeAuthStatus("live", "YouTube connected. Start a stream to send chat.");
  }
}

async function loadYouTubeAuthStatus() {
  try {
    youtubeAuth = await fetchJson("/api/auth/youtube/status");
    if (!youtubeAuth.configured) {
      setYouTubeAuthStatus("error", "YouTube OAuth is not configured on this server.");
    } else if (youtubeAuth.authorized) {
      setYouTubeAuthStatus("live", "YouTube connected. Start a stream to send chat.");
    } else {
      setYouTubeAuthStatus("idle", "Connect YouTube to send messages.");
    }
  } catch {
    youtubeAuth = { configured: false, authorized: false };
    setYouTubeAuthStatus("error", "Could not read YouTube authorization status.");
  } finally {
    updateChatComposerState();
  }
}

function readOAuthCallbackStatus() {
  const params = new URLSearchParams(window.location.search);
  const status = params.get("youtubeAuth");
  if (!status) return;

  if (status === "ok") {
    setYouTubeAuthStatus("live", "YouTube connected.");
  } else {
    setYouTubeAuthStatus("error", "YouTube connection failed.");
  }
  params.delete("youtubeAuth");
  const nextSearch = params.toString();
  const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
  window.history.replaceState({}, "", nextUrl);
}

function updateChatComposerState() {
  const configured = Boolean(youtubeAuth.configured);
  const authorized = Boolean(youtubeAuth.authorized);
  const hasStream = Boolean(currentPlayerVideoId);
  const canSend = configured && authorized && hasStream && !isSendingChatMessage;

  chatComposer.hidden = !configured;
  app.classList.toggle("has-chat-composer", configured);
  youtubeAuthButton.hidden = !configured || authorized;
  youtubeAuthButton.disabled = !configured;
  youtubeLogoutButton.hidden = !authorized;
  chatMessageInput.disabled = !canSend;
  sendChatButton.disabled = !canSend || !chatMessageInput.value.trim();

  if (!configured) {
    chatMessageInput.placeholder = "YouTube OAuth is not configured on this server";
  } else if (!authorized) {
    chatMessageInput.placeholder = "Connect YouTube to send a message";
  } else if (!hasStream) {
    chatMessageInput.placeholder = "Start a livestream to send a message";
  } else {
    chatMessageInput.placeholder = "Write to this YouTube live chat";
  }
}

async function sendChatMessage() {
  const text = chatMessageInput.value.trim();
  if (!text || isSendingChatMessage) return;

  isSendingChatMessage = true;
  updateChatComposerState();
  setYouTubeAuthStatus("waiting", "Sending message...");
  try {
    await fetchJson("/api/chat/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        video: videoInput.value.trim(),
        text
      })
    });
    chatMessageInput.value = "";
    setYouTubeAuthStatus("live", "Message sent.");
  } catch (error) {
    setYouTubeAuthStatus("error", error.message);
  } finally {
    isSendingChatMessage = false;
    updateChatComposerState();
  }
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.error || `Request failed with HTTP ${response.status}`);
  }
  return data;
}

function setYouTubeAuthStatus(kind, text) {
  youtubeAuthDot.className = `dot ${kind}`;
  youtubeAuthText.textContent = text;
}

function updateServiceViewerCount(value) {
  const count = Number(value);
  if (!Number.isFinite(count) || count < 1) {
    clearServiceViewerCount();
    return;
  }

  const label = `${count} watching here`;
  for (const badge of viewerCountBadges) {
    badge.textContent = label;
    badge.hidden = false;
  }
}

function clearServiceViewerCount() {
  for (const badge of viewerCountBadges) {
    badge.textContent = "Watching here: 0";
    badge.hidden = true;
  }
}

function setVideoCollapsed(collapsed) {
  videoPanel.classList.toggle("is-collapsed", collapsed);
  videoToggleButton.textContent = collapsed ? "Show" : "Hide";
  videoToggleButton.setAttribute("aria-expanded", String(!collapsed));

  if (collapsed) {
    videoFrame.removeAttribute("src");
  } else if (currentPlayerVideoId) {
    videoFrame.src = buildVideoEmbedUrl(currentPlayerVideoId);
  }
}

function buildVideoEmbedUrl(videoId) {
  const embedUrl = new URL(`https://www.youtube.com/embed/${encodeURIComponent(videoId)}`);
  embedUrl.searchParams.set("autoplay", "1");
  embedUrl.searchParams.set("mute", "1");
  embedUrl.searchParams.set("playsinline", "1");
  embedUrl.searchParams.set("rel", "0");
  return embedUrl.toString();
}

function addMessage(message) {
  const item = document.createElement("li");
  item.className = "message";

  const avatar = document.createElement("div");
  avatar.className = "avatar";
  if (message.authorPhoto) {
    const image = document.createElement("img");
    image.src = message.authorPhoto;
    image.alt = "";
    avatar.append(image);
  }

  const body = document.createElement("div");
  body.className = "message-body";

  const top = document.createElement("div");
  top.className = "message-top";

  const author = document.createElement("span");
  author.className = "author";
  author.textContent = message.authorName;
  top.append(author);

  for (const badge of badgesFor(message)) {
    const element = document.createElement("span");
    element.className = "badge";
    element.textContent = badge;
    top.append(element);
  }

  const time = document.createElement("span");
  time.className = "time";
  time.textContent = formatTime(message.publishedAt);
  top.append(time);

  const translated = document.createElement("div");
  translated.className = "translated";
  translated.textContent = message.translatedText || message.text;

  const original = document.createElement("div");
  original.className = "original";
  original.textContent = message.text;

  body.append(top, translated);
  if (message.translatedText && message.translatedText !== message.text) {
    body.append(original);
  }
  if (message.translationError) {
    const warning = document.createElement("div");
    warning.className = "original";
    warning.textContent = `Translation unavailable: ${message.translationError}`;
    body.append(warning);
  }

  item.append(avatar, body);
  feed.prepend(item);

  while (feed.children.length > 250) {
    feed.lastElementChild?.remove();
  }
}

function badgesFor(message) {
  const badges = [];
  if (message.isOwner) badges.push("owner");
  if (message.isModerator) badges.push("mod");
  if (message.isSponsor) badges.push("member");
  if (message.type && message.type !== "textMessageEvent") badges.push(message.type.replace("Event", ""));
  return badges;
}

function setStatus(kind, text) {
  statusDot.className = `dot ${kind}`;
  statusText.textContent = text;
}

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  }).format(date);
}
