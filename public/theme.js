/* 全站主题初始化、深色模式切换与通用交互工具（在 <head> 中同步加载，避免深色模式闪白） */
(function () {
  var root = document.documentElement;

  function stored() {
    try {
      return localStorage.getItem("theme");
    } catch (e) {
      return null;
    }
  }

  function preferred() {
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  var saved = stored();
  var theme = saved === "light" || saved === "dark" ? saved : preferred();
  root.setAttribute("data-theme", theme);

  function sync() {
    var current = root.getAttribute("data-theme") === "dark" ? "dark" : "light";
    var icon = document.getElementById("ti");
    if (icon) {
      icon.className = "ico " + (current === "dark" ? "ico-sun" : "ico-moon");
      icon.textContent = "";
    }
    var button = document.getElementById("tt");
    if (button) {
      button.setAttribute("aria-label", current === "dark" ? "切换浅色模式" : "切换深色模式");
      button.setAttribute("aria-pressed", current === "dark" ? "true" : "false");
    }
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) {
      metas[i].setAttribute("content", current === "dark" ? "#07090f" : "#f4f6fb");
    }
  }

  function apply(next) {
    root.setAttribute("data-theme", next);
    try {
      localStorage.setItem("theme", next);
    } catch (e) {}
    sync();
  }

  function bind() {
    sync();
    var button = document.getElementById("tt");
    if (!button || button.dataset.themeBound) return;
    button.dataset.themeBound = "1";
    button.addEventListener("click", function () {
      apply(root.getAttribute("data-theme") === "dark" ? "light" : "dark");
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind);
  } else {
    bind();
  }

  // 用户没有手动选择过主题时，跟随系统切换，避免刷新后才生效。
  if (window.matchMedia) {
    var mq = window.matchMedia("(prefers-color-scheme: dark)");
    var onSystemChange = function (event) {
      if (stored() === "light" || stored() === "dark") return;
      root.setAttribute("data-theme", event.matches ? "dark" : "light");
      sync();
    };
    if (typeof mq.addEventListener === "function") mq.addEventListener("change", onSystemChange);
    else if (typeof mq.addListener === "function") mq.addListener(onSystemChange);
  }

  window.HRTheme = {
    apply: apply,
    current: function () {
      return root.getAttribute("data-theme") === "dark" ? "dark" : "light";
    },
  };

  /* ---------- 通用交互工具 ---------- */

  function iconSpan(name) {
    var icon = document.createElement("span");
    icon.className = "ico ico-" + name;
    icon.setAttribute("aria-hidden", "true");
    return icon;
  }

  var manualCopyReturn = null;

  function closeManualCopy(modal) {
    modal.classList.remove("show");
    var target = manualCopyReturn;
    manualCopyReturn = null;
    if (target && target.focus) {
      try {
        target.focus();
      } catch (e) {}
    }
  }

  function showManualCopy(text, returnFocus) {
    var modal = document.getElementById("manualCopyModal");
    if (!modal) {
      modal = document.createElement("div");
      modal.id = "manualCopyModal";
      modal.className = "modal";
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");
      modal.setAttribute("aria-labelledby", "manualCopyTitle");
      modal.innerHTML =
        '<div class="modal-card"><div class="modal-title" id="manualCopyTitle">手动复制</div>' +
        '<p class="modal-desc">自动复制失败，请选择下面的文本后手动复制。</p>' +
        '<textarea class="input" id="manualCopyText" readonly aria-label="待复制文本" style="margin-top:12px;min-height:140px"></textarea>' +
        '<div class="modal-actions"><button class="btn btn-primary" id="manualCopyClose" type="button">关闭</button></div></div>';
      document.body.appendChild(modal);
      modal.addEventListener("click", function (event) {
        if (event.target === modal) closeManualCopy(modal);
      });
      document.getElementById("manualCopyClose").addEventListener("click", function () {
        closeManualCopy(modal);
      });
      modal.addEventListener("keydown", function (event) {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeManualCopy(modal);
        } else if (event.key === "Tab") {
          event.stopPropagation();
          trapFocus(event, modal.querySelector(".modal-card"));
        }
      });
    }
    if (!modal.classList.contains("show")) {
      manualCopyReturn = returnFocus || document.activeElement;
    }
    var ta = document.getElementById("manualCopyText");
    ta.value = text;
    modal.classList.add("show");
    setTimeout(function () {
      try {
        ta.focus();
        ta.select();
      } catch (e) {}
    }, 30);
  }

  function copy(text) {
    var returnFocus = document.activeElement;
    var attempt;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      attempt = navigator.clipboard.writeText(text).catch(fallback);
    } else {
      attempt = fallback();
    }
    return attempt.catch(function (err) {
      showManualCopy(text, returnFocus);
      throw err;
    });

    function fallback() {
      return new Promise(function (resolve, reject) {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "0";
        ta.style.left = "-9999px";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        var ok = false;
        try {
          ok = document.execCommand("copy");
        } catch (e) {}
        document.body.removeChild(ta);
        if (ok) resolve();
        else reject(new Error("copy failed"));
      });
    }
  }

  function toast(message, tone, duration) {
    var el = document.getElementById("toast");
    if (!el) {
      el = document.createElement("div");
      el.id = "toast";
      el.setAttribute("role", "status");
      el.setAttribute("aria-live", "polite");
      document.body.appendChild(el);
    }
    if (el._timer) clearTimeout(el._timer);
    el.textContent = "";
    el.appendChild(iconSpan(tone === "error" ? "alert" : tone === "success" ? "check-circle" : "info"));
    var text = document.createElement("span");
    text.textContent = message;
    el.appendChild(text);
    el.className = "toast show" + (tone ? " " + tone : "");
    el._timer = setTimeout(function () {
      el.className = "toast" + (tone ? " " + tone : "");
    }, duration || 2200);
  }

  function trapFocus(event, container) {
    if (event.key !== "Tab" || !container) return;
    var nodes = container.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    if (!nodes.length) return;
    var first = nodes[0];
    var last = nodes[nodes.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function setInvalid(el, invalid) {
    if (!el) return;
    if (invalid) el.setAttribute("aria-invalid", "true");
    else el.removeAttribute("aria-invalid");
  }

  window.HR = {
    copy: copy,
    toast: toast,
    trapFocus: trapFocus,
    setInvalid: setInvalid,
    icon: iconSpan,
  };
})();
