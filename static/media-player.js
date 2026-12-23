/* Shared media playback, lazy loading, and timeline UI helpers for feed, sets, and review. */
(() => {
  "use strict";

  let dateFormatter = null;

  function formatDate(value) {
    if (!value) return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    if (!dateFormatter) {
      dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
    }
    return dateFormatter.format(date);
  }

  function appendMeta(meta, text, className = "") {
    if (!text) return;
    const element = document.createElement("span");
    if (className) element.className = className;
    element.textContent = text;
    meta.appendChild(element);
  }

  function renderMeta(meta, item) {
    meta.replaceChildren();
    appendMeta(meta, item.uploaded_date ? `uploaded ${formatDate(item.uploaded_date)}` : "upload date unknown");
    if (item.recovered_at || item.recovery_generation > 0) {
      appendMeta(
        meta,
        item.recovered_at ? `recovered ${formatDate(item.recovered_at)}` : "recovered",
        "recovered",
      );
    }
  }

  function externalLink(item, text = "open source link") {
    const link = document.createElement("a");
    link.href = item.url;
    link.target = "_blank";
    link.rel = "noreferrer noopener";
    link.textContent = text;
    return link;
  }

  function feedbackButton(className, action, text, label) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.dataset.action = action;
    button.setAttribute("aria-label", label);
    button.textContent = text;
    return button;
  }

  async function copyText(text) {
    if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
  }

  function create(kind, label) {
    const media = document.createElement(kind === "video" ? "video" : "img");
    media.referrerPolicy = "no-referrer";
    if (kind === "video") {
      media.autoplay = true;
      media.controls = false;
      media.defaultMuted = true;
      media.loop = true;
      media.muted = true;
      media.preload = "auto";
      media.playsInline = true;
    } else {
      media.alt = label || "Feed item";
      media.loading = "eager";
      media.decoding = "async";
    }
    return media;
  }

  function createVideoPlaybackObserver() {
    if (!("IntersectionObserver" in window)) return null;
    return new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting && entry.intersectionRatio > 0) {
          entry.target.play().catch(() => {});
        } else {
          entry.target.pause();
        }
      });
    }, { threshold: [0, 0.01] });
  }

  function createMediaWindowObserver(rootMargin) {
    if (!("IntersectionObserver" in window)) return null;
    return new IntersectionObserver((entries) => {
      entries.forEach((entry) => entry.target._mediaController?.setNearViewport(entry.isIntersecting));
    }, { rootMargin, threshold: 0 });
  }

  function bindMobileMediaHeight() {
    const update = () => {
      if (!window.matchMedia("(max-width: 620px)").matches) {
        document.documentElement.style.removeProperty("--mobile-media-max-height");
        return;
      }
      const viewportHeight = window.visualViewport?.height || window.innerHeight;
      document.documentElement.style.setProperty(
        "--mobile-media-max-height",
        `${Math.floor(viewportHeight * 0.72)}px`,
      );
    };
    update();
    window.addEventListener("orientationchange", () => window.setTimeout(update, 250));
  }

  function createCardMedia(item, {
    onUnavailable = () => {},
    onResolved = null,
    mediaWindowObserver = null,
    videoPlaybackObserver = null,
    retryDelays = [1500, 4000, 9000],
    linkBuilder = externalLink,
    fallbackLabel = "Feed item",
  } = {}) {
    const wrapper = document.createElement("div");
    wrapper.className = "card-media is-loading";
    wrapper.textContent = "loading media…";
    let media = null;
    let resolved = null;
    let loading = false;
    let failed = false;
    let nearViewport = false;
    let disposed = false;
    let requestController = null;
    let retryTimer = null;
    let retryCount = 0;

    const cancelRetry = () => {
      if (retryTimer === null) return;
      window.clearTimeout(retryTimer);
      retryTimer = null;
    };

    const releaseMedia = ({ preserveHeight = false } = {}) => {
      if (preserveHeight) {
        const height = wrapper.getBoundingClientRect().height;
        if (height > 0) wrapper.style.minHeight = `${Math.ceil(height)}px`;
      }
      if (media?.tagName === "VIDEO") {
        videoPlaybackObserver?.unobserve(media);
        media.pause();
      }
      if (media) {
        media.onerror = null;
        media.onload = null;
        media.onloadeddata = null;
        media.removeAttribute("src");
        if (media.tagName === "VIDEO") media.load();
      }
      media = null;
    };

    const showSourceLink = () => {
      if (disposed) return;
      failed = true;
      cancelRetry();
      releaseMedia();
      wrapper.replaceChildren(linkBuilder(item, "open source link"));
      wrapper.className = "card-media is-ready card-link";
      wrapper.style.minHeight = "";
    };

    const scheduleRetry = (delay) => {
      if (disposed || !nearViewport) return;
      cancelRetry();
      releaseMedia({ preserveHeight: true });
      wrapper.replaceChildren();
      wrapper.className = "card-media is-loading";
      wrapper.textContent = "media is catching up…";
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        if (nearViewport && !disposed) load();
      }, delay);
    };

    const hideUnavailable = () => {
      if (disposed) return;
      controller.dispose();
      onUnavailable();
    };

    const handleMediaError = async () => {
      if (disposed) return;
      // Confirm a 404 with a tiny range request before hiding; network/codec errors keep retries.
      const probe = new AbortController();
      requestController?.abort();
      requestController = probe;
      const timeout = window.setTimeout(() => probe.abort(), 15000);
      try {
        const response = await fetch(resolved.url, {
          headers: { Range: "bytes=0-0" }, signal: probe.signal, cache: "no-store",
        });
        response.body?.cancel().catch(() => {});
        if (response.status === 404) {
          hideUnavailable();
          return;
        }
      } catch (_) {
        // An inconclusive probe must not hide content.
      } finally {
        window.clearTimeout(timeout);
        if (requestController === probe) requestController = null;
      }
      if (disposed) return;
      if (retryCount >= retryDelays.length) {
        showSourceLink();
        return;
      }
      scheduleRetry(retryDelays[retryCount]);
      retryCount += 1;
    };

    const showResolvedMedia = (payload) => {
      if (!payload || !["video", "image"].includes(payload.kind) || !payload.url) {
        showSourceLink();
        return;
      }
      resolved = payload;
      if (disposed || !nearViewport) return;
      onResolved?.(payload);
      if (!media || (media.tagName === "VIDEO") !== (resolved.kind === "video")) {
        media = create(resolved.kind, item.label || fallbackLabel);
      }
      wrapper.replaceChildren(media);
      wrapper.className = "card-media is-loading";
      media.onerror = handleMediaError;
      const onReady = () => {
        if (disposed || !media) return;
        wrapper.className = "card-media is-ready";
        wrapper.style.minHeight = "";
        media.style.width = "";
        media.style.height = "";
        if (resolved.kind === "video") {
          if (videoPlaybackObserver) videoPlaybackObserver.observe(media);
          else media.play().catch(() => {});
        }
      };
      if (resolved.kind === "video") media.onloadeddata = onReady;
      else media.onload = onReady;
      media.src = resolved.url;
      if (resolved.kind === "video") media.load();
    };

    const load = async () => {
      if (disposed || failed || loading || retryTimer !== null) return;
      if (resolved) {
        if (!media?.getAttribute("src")) showResolvedMedia(resolved);
        return;
      }
      loading = true;
      const currentController = new AbortController();
      requestController = currentController;
      try {
        const response = await fetch(`/api/feed/${item.content_link_id}/media`, {
          signal: currentController.signal,
        });
        const payload = await response.json().catch(() => ({}));
        if (response.status === 404) {
          hideUnavailable();
          return;
        }
        if (!response.ok) {
          const error = new Error(payload.detail || "media unavailable");
          error.isTransient = [429, 502, 503, 504].includes(response.status);
          error.retryAfter = Math.max(0, Number(response.headers.get("Retry-After")) || 0) * 1000;
          throw error;
        }
        showResolvedMedia(payload);
      } catch (error) {
        if (error.name === "AbortError") return;
        if (error.isTransient && retryCount < retryDelays.length && nearViewport) {
          const delay = Math.max(error.retryAfter, retryDelays[retryCount]);
          retryCount += 1;
          scheduleRetry(delay);
        } else {
          showSourceLink();
        }
      } finally {
        if (requestController === currentController) requestController = null;
        loading = false;
      }
    };

    const unload = () => {
      cancelRetry();
      if (!media || media.tagName !== "VIDEO" || !resolved || !media.getAttribute("src")) return;
      const rect = media.getBoundingClientRect();
      if (rect.height > 0) {
        wrapper.style.minHeight = `${Math.ceil(wrapper.getBoundingClientRect().height)}px`;
        media.style.width = `${Math.ceil(rect.width)}px`;
        media.style.height = `${Math.ceil(rect.height)}px`;
      }
      videoPlaybackObserver?.unobserve(media);
      media.pause();
      media.removeAttribute("src");
      media.load();
      wrapper.className = "card-media is-loading";
      wrapper.replaceChildren(media);
    };

    const controller = {
      element: wrapper,
      observe() {
        if (disposed) return;
        wrapper._mediaController = controller;
        if (mediaWindowObserver) mediaWindowObserver.observe(wrapper);
        else {
          nearViewport = true;
          load();
        }
      },
      setNearViewport(isNear) {
        nearViewport = isNear;
        if (isNear) load();
        else unload();
      },
      dispose() {
        disposed = true;
        nearViewport = false;
        cancelRetry();
        requestController?.abort();
        requestController = null;
        mediaWindowObserver?.unobserve(wrapper);
        releaseMedia();
      },
    };
    wrapper._mediaController = controller;
    return controller;
  }

  function createTimelineTools({ formEl, queryEl, toolsEl, searchBtn, topBtn, canShow }) {
    const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = null;

    const setVisible = (visible) => { toolsEl.hidden = !visible; };
    const update = () => { setVisible(canShow() && window.scrollY > 500); };
    const schedule = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        update();
      });
    };

    searchBtn.addEventListener("click", () => {
      const reducedMotion = reducedMotionQuery.matches;
      formEl.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
      window.setTimeout(() => queryEl.focus({ preventScroll: true }), reducedMotion ? 0 : 350);
    });
    topBtn.addEventListener("click", () => {
      formEl.scrollIntoView({ behavior: reducedMotionQuery.matches ? "auto" : "smooth", block: "start" });
    });
    window.addEventListener("scroll", schedule, { passive: true });
    return { setVisible, update };
  }

  window.HanniMedia = {
    create,
    createCardMedia,
    createVideoPlaybackObserver,
    createMediaWindowObserver,
    bindMobileMediaHeight,
    createTimelineTools,
    formatDate,
    appendMeta,
    renderMeta,
    externalLink,
    feedbackButton,
    copyText,
  };
})();
