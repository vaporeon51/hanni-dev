const BATCH_SIZE = 5;
const MEDIA_PRELOAD_MARGIN = "900px 0px";
const FIRST_MEDIA_HEAD_START_MS = 360;
const MEDIA_STAGGER_MS = 110;
const MEDIA_RETRY_DELAYS_MS = [1500, 4000, 9000];
const CONTINUATION_GAP_MS = 1100;
const VIEW_CACHE_CAPACITY = 1;
const state = {
  items: [],
  mode: "feed",
  collectionLabel: "",
  historyKey: "",
  navigationToken: 0,
  hasMore: false,
  loadingMore: false,
  retryContinuation: false,
  nextContinuationAt: 0,
  continuationTimer: null,
  query: "",
  sort: "random",
};
const viewCache = new Map();
const pendingMediaStarts = new Set();

const $ = (id) => document.getElementById(id);
const mediaKit = window.HanniMedia;
const navigation = window.SiteNavigation;
const filterOptions = { sorts: ["random", "latest", "top"], defaultSort: "random" };
navigation.normalize(filterOptions);

const filtersFromLocation = () => navigation.readFilters(filterOptions);
const filterUrl = (filters) => navigation.filterUrl(filters, { remove: ["collection"] });
const applyFilters = (filters) => {
  $("query").value = filters.query;
  $("sort").value = filters.sort;
};

function collectionIdFromLocation() {
  const value = new URL(window.location.href).searchParams.get("collection");
  return /^\d+$/.test(value || "") && Number(value) > 0 ? Number(value) : null;
}

function initializeHistory() {
  const collectionId = collectionIdFromLocation();
  state.mode = collectionId ? "collection" : "feed";
  state.historyKey = window.history.state?.viewKey || navigation.newKey();
  window.history.replaceState(
    { viewKey: state.historyKey, mode: state.mode, collectionId },
    "",
    window.location.href,
  );
  if ("scrollRestoration" in window.history) window.history.scrollRestoration = "manual";
}

mediaKit.bindMobileMediaHeight();
const videoPlaybackObserver = mediaKit.createVideoPlaybackObserver();
const mediaWindowObserver = mediaKit.createMediaWindowObserver(MEDIA_PRELOAD_MARGIN);

const feedEndObserver = "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && state.mode === "feed" && !state.loadingMore) {
        loadMoreFeed();
      }
    }, { rootMargin: "900px 0px", threshold: 0 })
  : null;

function refreshFeedSentinelObserver() {
  if (!feedEndObserver) return;
  const sentinel = $("feed-sentinel");
  feedEndObserver.unobserve(sentinel);
  feedEndObserver.observe(sentinel);
}

function setStatus(text) {
  const status = $("status");
  status.textContent = text;
  status.hidden = !text;
}

function setSentinel(text = "", stateClass = "") {
  const sentinel = $("feed-sentinel");
  sentinel.className = `feed-sentinel${stateClass ? ` ${stateClass}` : ""}`;
  sentinel.textContent = text;
}

function cancelContinuationTimer() {
  if (state.continuationTimer === null) return;
  window.clearTimeout(state.continuationTimer);
  state.continuationTimer = null;
}

function sentinelIsNearViewport() {
  return $("feed-sentinel").getBoundingClientRect().top <= window.innerHeight + 900;
}

function scheduleFeedContinuation() {
  if (state.continuationTimer !== null || state.mode !== "feed" || !state.hasMore || state.loadingMore) return;
  const delay = Math.max(0, state.nextContinuationAt - Date.now());
  state.continuationTimer = window.setTimeout(() => {
    state.continuationTimer = null;
    if (state.mode === "feed" && state.hasMore && sentinelIsNearViewport()) loadMoreFeed();
  }, delay);
}

const timelineTools = mediaKit.createTimelineTools({
  formEl: $("feed-form"),
  queryEl: $("query"),
  toolsEl: $("timeline-tools"),
  searchBtn: $("timeline-search"),
  topBtn: $("timeline-top"),
  canShow: () => state.mode === "feed",
});

function clearFeed() {
  cancelContinuationTimer();
  cancelPendingMediaStarts();
  const feed = $("feed");
  feed.querySelectorAll(".card").forEach((card) => card._mediaController?.dispose());
  while (feed.firstChild) feed.removeChild(feed.firstChild);
  setSentinel();
  setStatus("");
  timelineTools.setVisible(false);
}

function setCollectionHeading(label = "", count = 0) {
  const heading = $("collection-heading");
  heading.replaceChildren();
  heading.hidden = !label;
  if (!label) return;
  const title = document.createElement("strong");
  title.textContent = label;
  heading.append(title, ` · set of ${count}`);
}

function disposeView(snapshot) {
  snapshot.nodes.forEach((node) => node._mediaController?.dispose());
}

function cacheView(key, snapshot) {
  const previous = viewCache.get(key);
  if (previous) disposeView(previous);
  viewCache.set(key, snapshot);
  while (viewCache.size > VIEW_CACHE_CAPACITY) {
    const oldestKey = viewCache.keys().next().value;
    const oldest = viewCache.get(oldestKey);
    viewCache.delete(oldestKey);
    if (oldest) disposeView(oldest);
  }
}

function captureCurrentView() {
  cancelPendingMediaStarts();
  const scrollY = window.scrollY;
  const nodes = Array.from($("feed").childNodes);
  nodes.forEach((node) => node.remove());
  return {
    nodes,
    items: state.items,
    mode: state.mode,
    collectionLabel: state.collectionLabel,
    statusText: $("status").textContent,
    query: state.query,
    sort: state.sort,
    hasMore: state.hasMore,
    scrollY,
  };
}

function storeCurrentView() {
  if (state.loadingMore && !state.items.length) return;
  cacheView(state.historyKey, captureCurrentView());
}

const externalLink = (item, text = "open source") => mediaKit.externalLink(item, text);

function createMedia(item, onUnavailable = () => {}) {
  return window.HanniMedia.createCardMedia(item, {
    onUnavailable,
    onResolved: (payload) => showCollectionLink(item, Number(payload.collection_count) || 0),
    mediaWindowObserver,
    videoPlaybackObserver,
    retryDelays: MEDIA_RETRY_DELAYS_MS,
    linkBuilder: externalLink,
    fallbackLabel: "Feed item",
  });
}

function showCollectionLink(item, count) {
  if (state.mode !== "feed" || count < 2) return;
  const card = $("feed").querySelector(`[data-content-link-id="${item.content_link_id}"]`);
  const header = card?.querySelector(".card-header");
  if (!header || header.querySelector(".collection-link")) return;
  const link = document.createElement("a");
  link.className = "collection-link";
  const url = filterUrl({ query: state.query, sort: state.sort });
  url.pathname = "/feed";
  url.searchParams.set("collection", String(item.content_link_id));
  link.href = url.href;
  link.dataset.collectionId = String(item.content_link_id);
  link.textContent = `view set (${count}) →`;
  header.appendChild(link);
}

function renderCard(item) {
  const card = document.createElement("article");
  card.className = "card";
  card.dataset.contentLinkId = String(item.content_link_id);
  card._item = item;

  const media = createMedia(item, () => card.remove());
  if (media) card.appendChild(media.element);

  const body = document.createElement("div");
  body.className = "card-body";

  const header = document.createElement("div");
  header.className = "card-header";
  const title = document.createElement("a");
  title.className = "card-title filter-link";
  title.dataset.filterQuery = item.label || "untitled link";
  title.href = filterUrl({ query: title.dataset.filterQuery, sort: $("sort").value }).href;
  title.textContent = title.dataset.filterQuery;
  header.appendChild(title);
  body.appendChild(header);

  const meta = document.createElement("div");
  meta.className = "card-meta";
  mediaKit.renderMeta(meta, item);
  body.appendChild(meta);

  const actions = document.createElement("div");
  actions.className = "card-actions";
  actions.appendChild(mediaKit.feedbackButton("upvote", "upvote", "↑", "Upvote this link"));
  const score = document.createElement("span");
  score.className = "vote-score";
  score.dataset.count = "vote-score";
  score.textContent = `${(item.vote_score || 0) >= 0 ? "+" : ""}${item.vote_score || 0}`;
  score.title = "upvotes minus downvotes";
  actions.appendChild(score);
  actions.appendChild(mediaKit.feedbackButton("downvote", "downvote", "↓", "Downvote this link"));
  actions.appendChild(mediaKit.feedbackButton("report", "report", "report", "Report wrong idol"));
  actions.appendChild(mediaKit.feedbackButton("copy", "copy", "copy link", "Copy the Imgur link"));
  body.appendChild(actions);

  const message = document.createElement("p");
  message.className = "feedback-message";
  message.setAttribute("aria-live", "polite");
  body.appendChild(message);

  card.appendChild(body);
  card._mediaController = media;
  return card;
}

function cancelPendingMediaStarts() {
  pendingMediaStarts.forEach((timer) => window.clearTimeout(timer));
  pendingMediaStarts.clear();
}

function scheduleMediaStart(controller, delay) {
  const timer = window.setTimeout(() => {
    pendingMediaStarts.delete(timer);
    if (controller.element.isConnected) controller.observe();
  }, delay);
  pendingMediaStarts.add(timer);
}

function appendCards(items, { staggerMedia = true } = {}) {
  const cards = items.map((item) => renderCard(item));
  $("feed").append(...cards);
  cards.forEach((card, index) => {
    if (!staggerMedia || index === 0) {
      card._mediaController.observe();
      return;
    }
    scheduleMediaStart(
      card._mediaController,
      FIRST_MEDIA_HEAD_START_MS + (index - 1) * MEDIA_STAGGER_MS,
    );
  });
}

function renderFeed() {
  clearFeed();
  if (!state.items.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = state.mode === "collection"
      ? "this set has no available links ♡"
      : "no little links found — try another search ♡";
    $("feed").appendChild(empty);
    setStatus("0 links");
    setSentinel(state.mode === "feed" ? (state.hasMore ? "" : "end of results") : "");
    return;
  }
  appendCards(state.items);
  setStatus(`${state.items.length} link${state.items.length === 1 ? "" : "s"} loaded`);
  setSentinel(state.mode === "feed" ? (state.hasMore ? "" : "end of results") : "");
  timelineTools.update();
}

function restoreView(snapshot) {
  clearFeed();
  $("feed-form").querySelector('button[type="submit"]').disabled = false;
  state.items = snapshot.items;
  state.mode = snapshot.mode;
  state.collectionLabel = snapshot.collectionLabel;
  state.query = snapshot.query;
  state.sort = filterOptions.sorts.includes(snapshot.sort) ? snapshot.sort : filterOptions.defaultSort;
  state.hasMore = snapshot.hasMore;
  state.loadingMore = false;
  state.retryContinuation = false;
  $("query").value = snapshot.query;
  $("sort").value = state.sort;
  $("feed").append(...snapshot.nodes);
  $("feed").querySelectorAll(".card").forEach((card) => card._mediaController?.observe());
  setCollectionHeading(
    state.mode === "collection" ? state.collectionLabel : "",
    state.mode === "collection" ? state.items.length : 0,
  );
  setSentinel(state.mode === "feed" ? (state.hasMore ? "" : "end of results") : "");
  setStatus(snapshot.statusText);
  timelineTools.update();
  refreshFeedSentinelObserver();
  window.requestAnimationFrame(() => window.scrollTo({ top: snapshot.scrollY, behavior: "auto" }));
}

function setFeedbackMessage(card, text) {
  card.querySelector(".feedback-message").textContent = text;
}

function updateFeedback(card, payload) {
  const score = card.querySelector('[data-count="vote-score"]');
  if (score) score.textContent = `${payload.vote_score >= 0 ? "+" : ""}${payload.vote_score}`;
}

async function handleFeedback(card, control) {
  const id = card.dataset.contentLinkId;
  const action = control.dataset.action;
  control.disabled = true;
  try {
    if (action === "copy") {
      try {
        await mediaKit.copyText(card._item.url);
        setFeedbackMessage(card, "link copied ♡");
        const response = await fetch(`/api/feed/${id}/vote/up`, { method: "POST" });
        if (response.ok) updateFeedback(card, await response.json().catch(() => ({})));
      } catch (_) {
        setFeedbackMessage(card, "couldn't copy automatically — use the source link");
      }
      return;
    }

    const endpoint = action === "report"
      ? `/api/feed/${id}/report?reason=wrong_idol`
      : `/api/feed/${id}/vote/${action === "upvote" ? "up" : "down"}`;
    const response = await fetch(endpoint, { method: "POST" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.detail || "That action could not be recorded.");
    updateFeedback(card, payload);
    setFeedbackMessage(card, action === "report" ? "thanks — wrong idol report recorded ♡" : "vote recorded ♡");
  } catch (error) {
    setFeedbackMessage(card, error.message || "That action could not be recorded.");
  } finally {
    control.disabled = false;
    if (action === "copy") control.blur();
  }
}

async function loadCollection(contentLinkId) {
  const navigationToken = ++state.navigationToken;
  clearFeed();
  state.mode = "collection";
  state.collectionLabel = "";
  state.items = [];
  state.hasMore = false;
  state.loadingMore = false;
  state.retryContinuation = false;
  setCollectionHeading();
  setSentinel("finding this set…", "is-loading");
  try {
    const response = await fetch(`/api/collections/${contentLinkId}`);
    const payload = await response.json().catch(() => ({}));
    if (navigationToken !== state.navigationToken) return;
    if (!response.ok) throw new Error(payload.detail || "set unavailable");
    state.items = payload.items || [];
    state.collectionLabel = payload.label || "content set";
    setCollectionHeading(state.collectionLabel, state.items.length);
    window.scrollTo({ top: 0, behavior: "auto" });
    renderFeed();
  } catch (error) {
    if (navigationToken !== state.navigationToken) return;
    const message = document.createElement("p");
    message.className = "empty";
    message.textContent = error.message || "set unavailable — try again shortly";
    $("feed").appendChild(message);
    setSentinel();
    setStatus("");
  }
}

function navigateToCollection(contentLinkId, href) {
  storeCurrentView();
  state.historyKey = navigation.newKey();
  window.history.pushState(
    { viewKey: state.historyKey, mode: "collection", collectionId: contentLinkId },
    "",
    href,
  );
  loadCollection(contentLinkId);
}

function navigateFeed(filters) {
  const url = filterUrl(filters);
  if (url.href !== window.location.href) {
    storeCurrentView();
    state.historyKey = navigation.newKey();
    window.history.pushState(
      { viewKey: state.historyKey, mode: "feed", collectionId: null },
      "",
      url.href,
    );
  }
  applyFilters(filters);
  loadFeed();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function submitFeedFilters(event) {
  event.preventDefault();
  navigateFeed({ query: $("query").value.trim(), sort: $("sort").value });
}

function loadViewFromLocation() {
  const filters = filtersFromLocation();
  applyFilters(filters);
  state.query = $("query").value;
  state.sort = filters.sort;
  const collectionId = collectionIdFromLocation();
  if (collectionId) loadCollection(collectionId);
  else loadFeed();
}

async function loadFeed() {
  const navigationToken = ++state.navigationToken;
  state.mode = "feed";
  state.collectionLabel = "";
  state.query = $("query").value.trim();
  const requestedSort = $("sort").value;
  state.sort = filterOptions.sorts.includes(requestedSort) ? requestedSort : filterOptions.defaultSort;
  state.items = [];
  state.hasMore = true;
  state.loadingMore = true;
  state.retryContinuation = false;
  state.nextContinuationAt = 0;
  setCollectionHeading();
  $("query").blur();
  clearFeed();
  setSentinel("finding little links…", "is-loading");
  const params = new URLSearchParams({ limit: String(BATCH_SIZE), sort: state.sort });
  const submitButton = $("feed-form").querySelector('button[type="submit"]');
  submitButton.disabled = true;
  if (state.query) params.set("q", state.query);
  try {
    const response = await fetch(`/api/feed?${params.toString()}`);
    const payload = await response.json().catch(() => ({}));
    if (navigationToken !== state.navigationToken) return;
    if (!response.ok) throw new Error(payload.detail || "feed unavailable");
    const items = payload.items || [];
    state.items = items;
    state.hasMore = payload.has_more !== false && items.length > 0;
    state.retryContinuation = false;
    if (items.length) {
      appendCards(items);
      setStatus(`${items.length} link${items.length === 1 ? "" : "s"} loaded`);
    } else {
      const empty = document.createElement("p");
      empty.className = "empty";
      empty.textContent = "no little links found — try another search ♡";
      $("feed").appendChild(empty);
      setStatus("0 links");
    }
    setSentinel(state.hasMore ? "" : "end of results");
    refreshFeedSentinelObserver();
  } catch (_) {
    if (navigationToken !== state.navigationToken) return;
    state.hasMore = false;
    state.retryContinuation = false;
    setSentinel("couldn't load feed · tap to retry", "is-error");
    setStatus("");
  } finally {
    if (navigationToken === state.navigationToken) {
      state.loadingMore = false;
      submitButton.disabled = false;
    }
  }
}

async function loadMoreFeed() {
  if (state.mode !== "feed" || !state.hasMore || state.loadingMore) return;
  if (Date.now() < state.nextContinuationAt) {
    scheduleFeedContinuation();
    return;
  }
  const navigationToken = state.navigationToken;
  state.loadingMore = true;
  state.retryContinuation = false;
  setSentinel("finding more little links…", "is-loading");
  try {
    const params = new URLSearchParams({
      limit: String(BATCH_SIZE),
      sort: state.sort,
      continuation: "true",
    });
    if (state.query) params.set("q", state.query);
    if (state.sort !== "random") params.set("offset", String(state.items.length));
    const response = await fetch(`/api/feed?${params.toString()}`);
    const payload = await response.json().catch(() => ({}));
    if (navigationToken !== state.navigationToken) return;
    if (!response.ok) throw new Error(payload.detail || "more links unavailable");
    const knownIds = new Set(state.items.map((item) => item.content_link_id));
    const incoming = (payload.items || []).filter((item) => !knownIds.has(item.content_link_id));
    state.hasMore = payload.has_more !== false && incoming.length > 0;
    state.retryContinuation = false;
    if (incoming.length) {
      state.items.push(...incoming);
      appendCards(incoming);
      setStatus(`${state.items.length} links loaded`);
    }
    state.nextContinuationAt = state.hasMore ? Date.now() + CONTINUATION_GAP_MS : 0;
    setSentinel(state.hasMore ? "" : "end of results");
    refreshFeedSentinelObserver();
  } catch (_) {
    if (navigationToken !== state.navigationToken) return;
    state.hasMore = true;
    state.retryContinuation = true;
    state.nextContinuationAt = 0;
    setSentinel("couldn't load more · tap to retry", "is-error");
  } finally {
    if (navigationToken === state.navigationToken) state.loadingMore = false;
  }
}

window.addEventListener("popstate", (event) => {
  state.navigationToken += 1;
  const nextHistoryKey = event.state?.viewKey || navigation.newKey();
  const snapshot = viewCache.get(nextHistoryKey);
  if (snapshot) viewCache.delete(nextHistoryKey);
  storeCurrentView();
  state.historyKey = nextHistoryKey;
  if (snapshot) {
    restoreView(snapshot);
    return;
  }
  window.scrollTo({ top: 0, behavior: "auto" });
  loadViewFromLocation();
});

$("feed-form").addEventListener("submit", submitFeedFilters);
$("sort").addEventListener("change", submitFeedFilters);
$("feed-sentinel").addEventListener("click", () => {
  if ($("feed-sentinel").classList.contains("is-error") && !state.retryContinuation) loadFeed();
  else loadMoreFeed();
});
refreshFeedSentinelObserver();
$("feed").addEventListener("click", (event) => {
  const titleFilter = event.target.closest("a[data-filter-query]");
  if (titleFilter) {
    if (!navigation.isPlainClick(event)) return;
    event.preventDefault();
    navigateFeed({ query: titleFilter.dataset.filterQuery, sort: $("sort").value });
    return;
  }
  const collectionLink = event.target.closest("a.collection-link");
  if (collectionLink) {
    if (!navigation.isPlainClick(event)) return;
    event.preventDefault();
    navigateToCollection(Number(collectionLink.dataset.collectionId), collectionLink.href);
    return;
  }
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const card = button.closest(".card");
  if (card) handleFeedback(card, button);
});

initializeHistory();
loadViewFromLocation();
