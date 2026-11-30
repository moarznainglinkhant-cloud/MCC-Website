// Public "Newsletter" page (newsletter.html).
// Reads published issues straight from Supabase (same project the exec area
// uses -- js/exec-config.js's URL/key are safe to be public, Row Level
// Security is what keeps drafts private). Each issue's actual text lives in
// a Google Doc; this page fetches that doc's "Publish to web" HTML and
// renders a stripped, re-styled copy of it on the site itself, so a visitor
// never sees Google Docs at all.
(function () {
  "use strict";

  function $(id) { return document.getElementById(id); }

  var cfg = window.MCC_EXEC_CONFIG || {};
  var configured = cfg.url && cfg.key && window.supabase;

  function formatDate(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" });
  }

  function showArticleView(show) {
    $("nl-list-wrap").closest("section").hidden = show;
    $("newsletter-article").hidden = !show;
  }

  // Google's published HTML wraps the real content in #contents .doc-content,
  // with an inline <style> above it that reuses generic classes (c0, c1, title,
  // subtitle, ...) for the doc's own formatting. We don't want that styling --
  // the site's own CSS should control how it looks -- so this keeps the tag
  // structure (headings, paragraphs, links, lists, images) and strips classes
  // and inline styles, after first promoting the doc's Title paragraph to a
  // real <h1> and tagging the Subtitle paragraph so CSS can still style it.
  function sanitizeDocContent(root) {
    root.querySelectorAll("p.subtitle").forEach(function (p) {
      p.setAttribute("data-nl", "subtitle");
    });
    root.querySelectorAll("p.title").forEach(function (p) {
      var h = root.ownerDocument.createElement("h1");
      h.innerHTML = p.innerHTML;
      p.replaceWith(h);
    });

    // Google rewrites links through a "www.google.com/url?q=..." redirect --
    // unwrap that back to the real target.
    root.querySelectorAll("a[href]").forEach(function (a) {
      try {
        var u = new URL(a.getAttribute("href"), location.href);
        if (u.hostname === "www.google.com" && u.pathname === "/url" && u.searchParams.get("q")) {
          a.setAttribute("href", u.searchParams.get("q"));
        }
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener");
      } catch (e) { /* leave it as-is */ }
    });

    root.querySelectorAll("*").forEach(function (el) {
      el.removeAttribute("style");
      if (el.tagName !== "A" && el.tagName !== "IMG") el.removeAttribute("class");
      el.removeAttribute("id");
    });
    root.removeAttribute("id");
    return root;
  }

  // Designed (HTML email) issues live in the repo under newsletter/<id>/ and are
  // listed in newsletter/issues.json; only entries with "public": true show here.
  function loadDesignedIssues() {
    return fetch("newsletter/issues.json", { cache: "no-cache" })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (list) {
        return (Array.isArray(list) ? list : []).filter(function (d) {
          return d && d.public && typeof d.path === "string" && /^newsletter\/[\w-]+\/$/.test(d.path);
        });
      })
      .catch(function () { return []; });
  }

  function addRow(listEl, name, href, metaText) {
    var li = document.createElement("li");
    li.className = "nl-pub-row";
    var a = document.createElement("a");
    a.className = "nl-pub-name";
    a.href = href;
    a.textContent = name;
    var meta = document.createElement("span");
    meta.className = "nl-pub-meta";
    meta.textContent = metaText;
    li.appendChild(a);
    li.appendChild(meta);
    listEl.appendChild(li);
  }

  function renderList() {
    var stateEl = $("nl-pub-list-state"), emptyEl = $("nl-pub-empty"), listEl = $("nl-pub-list");
    var designed = loadDesignedIssues();
    var docs = configured ? window.MCC_SUPABASE.from("newsletters")
      .select("id, name, updated_at, publish_link")
      .order("updated_at", { ascending: false })
      .then(function (r) { return r.error ? null : (r.data || []).filter(function (n) { return n.publish_link; }); },
            function () { return null; }) : Promise.resolve([]);
    Promise.all([designed, docs]).then(function (res) {
      var des = res[0], rows = res[1];
      if (rows === null && !des.length) { stateEl.textContent = "Couldn't load the newsletter list right now."; return; }
      stateEl.hidden = true;
      rows = rows || [];
      if (!des.length && !rows.length) { emptyEl.hidden = false; return; }
      des.forEach(function (d) {
        addRow(listEl, d.name, d.path, d.date ? formatDate(d.date + "T12:00:00") : "");
      });
      rows.forEach(function (n) {
        addRow(listEl, n.name, "newsletter.html?id=" + encodeURIComponent(n.id), "Updated " + formatDate(n.updated_at));
      });
      listEl.hidden = false;
    });
  }

  function renderIssue(id) {
    showArticleView(true);
    var stateEl = $("nl-article-state"), bodyWrap = $("nl-article-body-wrap");
    window.MCC_SUPABASE.from("newsletters")
      .select("id, name, updated_at, publish_link")
      .eq("id", id)
      .maybeSingle()
      .then(function (r) {
        if (r.error || !r.data) { stateEl.textContent = "That newsletter isn't available."; return null; }
        var row = r.data;
        if (!row.publish_link) { stateEl.textContent = "This issue hasn't been published yet."; return null; }
        document.title = row.name + " — Newsletter — Myanmar Culture Club";
        $("nl-article-title").textContent = row.name;
        $("nl-article-meta").textContent = "Updated " + formatDate(row.updated_at);
        return fetch(row.publish_link).then(function (resp) {
          if (!resp.ok) throw new Error("fetch failed: " + resp.status);
          return resp.text();
        });
      })
      .then(function (html) {
        if (html == null) return;
        var parsed = new DOMParser().parseFromString(html, "text/html");
        var root = parsed.querySelector("#contents .doc-content") || parsed.querySelector("#contents");
        if (!root) throw new Error("couldn't find the document's content");
        sanitizeDocContent(root);
        bodyWrap.innerHTML = "";
        bodyWrap.appendChild(document.importNode(root, true));
        stateEl.hidden = true;
      })
      .catch(function () {
        stateEl.textContent = "Couldn't load this newsletter right now.";
      });
  }

  if (configured) window.MCC_SUPABASE = window.supabase.createClient(cfg.url, cfg.key);

  var params = new URLSearchParams(location.search);
  var id = params.get("id");
  if (id && configured) renderIssue(id); else renderList();
})();
