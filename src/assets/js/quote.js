// Say HEY quote form.
// Posts multipart/form-data to `quoteEndpoint` from src/_data/site.json (the site's own
// /api/quote, see quote-api.js): every field by name, plus any attached site plans under
// `files`. It expects a JSON response of the shape { ok: true } or { ok: false, message }.
// If `quoteEndpoint` is empty the form runs in demo mode and sends nothing.
(function () {
  const form = document.getElementById("quote-form");
  if (!form) return;

  const endpoint = form.dataset.endpoint || "";
  const status = document.getElementById("quote-status");
  const done = document.getElementById("quote-done");
  const summary = document.getElementById("quote-summary");
  const submit = form.querySelector('button[type="submit"]');

  // ---- attachments (site plans / drawings) ----
  const MAX_FILES = 10;
  const MAX_BYTES = 25 * 1024 * 1024;
  const fileInput = document.getElementById("quote-files");
  const fileList = document.getElementById("file-list");
  const dropzone = fileInput ? fileInput.closest(".dropzone") : null;
  let files = [];

  const fmtSize = (n) => (n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");

  const renderFiles = () => {
    if (!fileList) return;
    fileList.innerHTML = files
      .map((f, i) => `<li class="file-list__item"><span class="file-list__name">${escapeHtml(f.name)}</span><span class="file-list__size">${fmtSize(f.size)}</span><button type="button" class="file-list__remove" data-index="${i}" aria-label="Remove ${escapeHtml(f.name)}">&times;</button></li>`)
      .join("");
    if (dropzone) dropzone.classList.toggle("has-files", files.length > 0);
  };

  const addFiles = (incoming) => {
    const next = [...files];
    let total = next.reduce((s, f) => s + f.size, 0);
    for (const f of incoming) {
      if (next.some((x) => x.name === f.name && x.size === f.size)) continue;
      if (next.length >= MAX_FILES) { setStatus(`Up to ${MAX_FILES} files per HEY. Zip the rest or send them by email.`, "error"); break; }
      if (total + f.size > MAX_BYTES) { setStatus("That pushes the attachments past 25 MB. Drop a file or email the big ones.", "error"); continue; }
      next.push(f); total += f.size;
    }
    files = next;
    renderFiles();
  };

  if (fileInput) {
    fileInput.addEventListener("change", () => { addFiles(Array.from(fileInput.files || [])); fileInput.value = ""; });
    fileList.addEventListener("click", (e) => {
      const btn = e.target.closest(".file-list__remove");
      if (!btn) return;
      files.splice(Number(btn.dataset.index), 1);
      renderFiles();
      setStatus("", "");
    });
    ["dragenter", "dragover"].forEach((t) => dropzone.addEventListener(t, (e) => { e.preventDefault(); dropzone.classList.add("is-over"); }));
    ["dragleave", "drop"].forEach((t) => dropzone.addEventListener(t, (e) => { e.preventDefault(); dropzone.classList.remove("is-over"); }));
    dropzone.addEventListener("drop", (e) => addFiles(Array.from(e.dataTransfer?.files || [])));
  }

  // Prefill from the home page quote card (?property=&service=&quantity=&zip=)
  const params = new URLSearchParams(window.location.search);
  for (const [key, value] of params) {
    const el = form.elements[key];
    if (el && value) { el.value = value; el.dispatchEvent(new Event("heywire:prefill")); }
  }

  const labelFor = (name) => {
    const el = form.elements[name];
    if (!el) return "";
    if (el.tagName === "SELECT") return el.options[el.selectedIndex]?.text || "";
    return el.value;
  };

  const setStatus = (text, kind) => {
    status.textContent = text;
    status.dataset.kind = kind || "";
  };

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!form.reportValidity()) return;

    const body = new FormData(form);

    // Service area: live / soon / waitlist, decided by the property ZIP (see site.js).
    const areaResult = window.heywireArea ? window.heywireArea(body.get("zip")) : null;
    const areaStatus = areaResult ? areaResult.status : "unknown";
    if (areaStatus === "outside") {
      setStatus("HEYwire quotes US properties only. Enter the property's 5-digit US ZIP code.", "error");
      form.elements.zip.focus();
      return;
    }
    body.set("area", areaStatus);
    body.set("areaName", areaResult && areaResult.area ? areaResult.area.name : "");

    // Cloudflare Turnstile: the widget adds a hidden cf-turnstile-response field once
    // the check passes. The endpoint must verify that token server-side (see README).
    if (form.querySelector(".cf-turnstile") && !body.get("cf-turnstile-response")) {
      setStatus("One more thing: finish the quick human check above, then Say HEY.", "error");
      return;
    }

    body.delete("files");
    files.forEach((f) => body.append("files", f, f.name));
    body.set("submittedAt", new Date().toISOString());
    body.set("source", "getheywire.com");

    submit.disabled = true;
    setStatus("Sending your job…", "busy");

    const contactAddr = form.dataset.contact || "us";
    try {
      if (endpoint) {
        // A file the browser can no longer read (moved, renamed, or still in the cloud) makes the
        // whole upload fail with no explanation, so check each one first and name the culprit.
        for (const f of files) {
          try {
            await f.slice(0, 1).arrayBuffer();
          } catch (readErr) {
            const err = new Error("Unreadable attachment: " + f.name);
            err.userMessage = "We could not read \u201c" + f.name + "\u201d. Remove it and attach it again, or send without it and email it to " + contactAddr + ".";
            throw err;
          }
        }

        let res;
        try {
          res = await fetch(endpoint, { method: "POST", body });
        } catch (netErr) {
          // The request never got an answer: connection dropped, or something on the network blocked it.
          const err = new Error("Network failure: " + (netErr && netErr.message));
          err.userMessage = files.length
            ? "That did not go through. Try sending without the attachments, then email them to " + contactAddr + ". (Ref: upload)"
            : "That did not go through. Check your connection and try again, or email " + contactAddr + ". (Ref: network)";
          throw err;
        }
        const json = await res.json().catch(() => ({}));
        if (!res.ok || (json && json.ok === false)) {
          const err = new Error((json && json.message) || "Request failed: " + res.status);
          // The endpoint writes its own customer-facing messages; show them as they are.
          err.userMessage = json && json.message ? json.message : "Something went wrong on our end. Email " + contactAddr + " and we will price it by hand. (Ref: " + res.status + ")";
          throw err;
        }
      } else {
        // Demo mode: simulate the round trip so the flow can be reviewed.
        await new Promise((r) => setTimeout(r, 900));
      }

      summary.innerHTML = [
        ["Property", labelFor("property")],
        ["Work", labelFor("service")],
        ["Count", labelFor("quantity")],
        ["ZIP", labelFor("zip") + (areaResult && areaResult.area ? " · " + areaResult.area.name : "")],
        ["Timing", labelFor("timing")],
        ["As-builts", form.elements.asbuilt && form.elements.asbuilt.checked ? "Added" : ""],
        ["Attached", files.length ? files.length + (files.length === 1 ? " file" : " files") : ""],
      ]
        .filter(([, v]) => v)
        .map(([k, v]) => `<div class="summary__row"><span>${k}</span><strong>${escapeHtml(v)}</strong></div>`)
        .join("");

      const title = document.getElementById("quote-done-title");
      const lede = document.getElementById("quote-done-lede");
      const note = document.getElementById("quote-done-note");
      const contact = form.dataset.contact || "us";
      if (areaStatus === "waitlist") {
        title.textContent = "Not there yet. You're first in line.";
        lede.textContent = "We are not live in that ZIP yet. Your HEY is on the list for the area, and you hear from us the moment crews are onboarding there.";
        note.innerHTML = "Big job that cannot wait for us to arrive? Email <a href=\"mailto:" + contact + "\">" + contact + "</a> and we will see what we can do sooner.";
      } else if (areaStatus === "soon") {
        title.textContent = "You said HEY. Just in time.";
        lede.textContent = "Crews are onboarding in " + areaResult.area.name + " now. Your job is first in line, and a fixed price follows as soon as they are live.";
      }

      form.hidden = true;
      done.hidden = false;
      done.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (err) {
      if (window.console) console.error("quote form:", err);
      setStatus(err.userMessage || "Something went wrong on our end. Email " + (form.dataset.contact || "us") + " and we will price it by hand. (Ref: page)", "error");
      submit.disabled = false;
      if (window.turnstile) window.turnstile.reset();
    }
  });

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
})();
