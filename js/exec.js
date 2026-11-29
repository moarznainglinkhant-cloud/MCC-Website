// Exec-only area: sign-in (login.html) and the dashboard (exec.html).
// Backend: Supabase (hosted Postgres + Auth). Needs js/supabase.js and js/exec-config.js first.
(function () {
  "use strict";

  var page = document.body.getAttribute("data-page");
  var cfg = window.MCC_EXEC_CONFIG || {};
  var configured = cfg.url && cfg.key && cfg.url.indexOf("PASTE_") !== 0 && cfg.key.indexOf("PASTE_") !== 0;

  function $(id) { return document.getElementById(id); }
  function setMsg(node, text, kind) {
    if (!node) return;
    node.textContent = text || "";            // textContent only: never inject text as HTML
    node.className = "msg" + (kind ? " " + kind : "");
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function when(iso) {
    var d = new Date(iso);
    if (isNaN(d)) return "";
    var s = (Date.now() - d.getTime()) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + " min ago";
    if (s < 86400) return Math.floor(s / 3600) + " h ago";
    if (s < 86400 * 7) return Math.floor(s / 86400) + " d ago";
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }
  // Visit tracking (best effort, never blocks the page). One id per browser tab visit.
  var SID_KEY = "mcc_sid";
  function newSid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0; return (c === "x" ? r : (r & 3 | 8)).toString(16);
    });
  }
  function getSid(create) {
    var id = null;
    try { id = sessionStorage.getItem(SID_KEY); } catch (e) { /* ignore */ }
    if (!id && create) { id = newSid(); try { sessionStorage.setItem(SID_KEY, id); } catch (e) { /* ignore */ } }
    return id;
  }
  function clearSid() { try { sessionStorage.removeItem(SID_KEY); } catch (e) { /* ignore */ } }

  function reducedMotion() { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; }
  function localToday() {
    var d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function dueLabel(ymd) {
    var d = new Date(ymd + "T00:00:00");
    return isNaN(d) ? ymd : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  // ---------- show/hide password on the sign-in form ----------
  (function () {
    var t = $("pw-toggle"), i = $("password");
    if (!t || !i) return;
    t.addEventListener("click", function () {
      var show = i.type === "password";
      i.type = show ? "text" : "password";
      t.textContent = show ? "Hide" : "Show";
      t.setAttribute("aria-pressed", show ? "true" : "false");
      i.focus();
    });
  })();

  // ---------- not configured yet ----------
  if (!configured || !window.supabase) {
    var m = $("msg");
    if (m) setMsg(m, "The exec area isn't connected to its database yet.", "info");
    var f = $("login-form");
    if (f) f.querySelectorAll("input,button").forEach(function (x) { x.disabled = true; });
    var bt = $("boot-text");
    if (bt) bt.textContent = "The exec area isn't connected to its database yet. Add the Supabase URL and key in js/exec-config.js.";
    return;
  }

  // A password-recovery link arrives as exec.html#access_token=...&type=recovery. Only then
  // do we let the client read the session out of the URL (it stays off everywhere else).
  var isRecovery = page === "exec" && /[#&]type=recovery(&|$)/.test(location.hash);

  var sb = window.supabase.createClient(cfg.url, cfg.key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: isRecovery }
  });

  // ---------- login page ----------
  if (page === "login") {
    var form = $("login-form"), msg = $("msg"), btn = $("login-btn");

    if (/error_code=|error=access_denied/.test(location.hash)) {
      setMsg(msg, "That reset link has expired or was already used. Ask the Website Coordinator for a fresh one.", "error");
      if (window.history && history.replaceState) history.replaceState(null, "", location.pathname);
    } else {
      sb.auth.getSession().then(function (r) {
        if (r.data && r.data.session) location.replace("exec.html");
      });
    }

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var email = $("email").value.trim();
      var password = $("password").value;
      if (!email || !password) { setMsg(msg, "Enter your email and password.", "error"); return; }
      btn.disabled = true;
      setMsg(msg, "Signing in…", "info");
      sb.auth.signInWithPassword({ email: email, password: password }).then(function (r) {
        if (r.error) {
          btn.disabled = false;
          // One generic message for every failure, so the form never reveals which emails exist.
          setMsg(msg, "That email and password didn't match. Try again.", "error");
          $("password").value = "";
          return;
        }
        clearSid();
        var go = function () { location.href = "exec.html"; };
        var t = setTimeout(go, 1500);           // never hold the sign-in up for tracking
        try {
          sb.rpc("track_activity", { p_session: getSid(true), p_signin: true })
            .then(function () { clearTimeout(t); go(); }, function () { clearTimeout(t); go(); });
        } catch (e) { clearTimeout(t); go(); }
      }).catch(function () {
        btn.disabled = false;
        setMsg(msg, "Couldn't reach the server. Check your connection and try again.", "error");
      });
    });
  }

  // ---------- exec dashboard ----------
  if (page === "exec") {
    var me = null;            // { id, name, role, email }
    var team = [];            // [{ id, display_name, role }]
    var names = {};           // id -> display_name
    var todos = [];
    var newsletters = [];
    var designedIssues = [];   // designed email issues hosted on the site (newsletter/issues.json)
    var todoFilter = "open";

    // Pings once on open, then every minute while the tab is visible (and once when it's hidden).
    var heartbeatOn = false;
    function startHeartbeat() {
      if (heartbeatOn) return;
      heartbeatOn = true;
      var sid = getSid(true);
      function ping() {
        try { sb.rpc("track_activity", { p_session: sid, p_signin: false }).then(function () {}, function () {}); } catch (e) { /* ignore */ }
      }
      ping();
      setInterval(function () { if (document.visibilityState === "visible") ping(); }, 60000);
      document.addEventListener("visibilitychange", function () { ping(); });
    }

    function goLogin() { location.replace("login.html"); }
    function nameOf(id) { return names[id] || "An exec"; }

    // ----- Announcement banner (latest row; hidden if none or table not set up yet) -----
    function loadAnnouncement() {
      return sb.from("announcements").select("body, created_at").order("created_at", { ascending: false }).limit(1)
        .then(function (r) {
          var row = r.data && r.data[0];
          if (r.error || !row) return;
          $("announce-body").textContent = row.body;
          $("announce-meta").textContent = "Posted " + when(row.created_at);
          $("announce").hidden = false;
        });
    }

    // ----- Team roster (feeds the name lookup + assignee dropdown) -----
    function loadTeam() {
      return sb.from("profiles").select("id, display_name, role").order("created_at", { ascending: true })
        .then(function (r) {
          if (r.error || !r.data || !r.data.length) return;
          team = r.data;
          names = {};
          team.forEach(function (p) { names[p.id] = p.display_name; });
        });
    }

    // ----- Reactions on shout-outs -----
    var EMOJIS = ["🎉", "👏", "🔥", "💛"];

    // One reaction per exec per shout-out: click yours again to remove it, click another to switch.
    function toggleReaction(shoutId, emoji, current, b) {
      b.disabled = true;
      var t = sb.from("shoutout_reactions");
      var q = current === emoji
        ? t.delete().eq("shoutout_id", shoutId).eq("user_id", me.id)
        : current
          ? t.update({ emoji: emoji }).eq("shoutout_id", shoutId).eq("user_id", me.id)
          : t.insert({ shoutout_id: shoutId, emoji: emoji });
      q.then(function (r) {
        if (r.error) { b.disabled = false; setMsg($("shout-msg"), "Couldn't save that reaction.", "error"); }
        else loadShouts();
      });
    }

    function reactionBar(s) {
      var bar = el("div", "reacts");
      var rs = s.shoutout_reactions || [];
      var mineRow = rs.filter(function (x) { return me && x.user_id === me.id; })[0];
      var current = mineRow ? mineRow.emoji : null;
      EMOJIS.forEach(function (emoji) {
        var who = rs.filter(function (x) { return x.emoji === emoji; });
        var mine = current === emoji;
        var b = el("button", "react" + (mine ? " on" : ""));
        b.type = "button";
        b.setAttribute("aria-pressed", String(mine));
        b.appendChild(el("span", null, emoji));
        if (who.length) b.appendChild(el("span", "n", String(who.length)));
        b.title = who.length ? who.map(function (x) { return nameOf(x.user_id); }).join(", ") : "React with " + emoji;
        b.addEventListener("click", function () { toggleReaction(s.id, emoji, current, b); });
        bar.appendChild(b);
      });
      return bar;
    }

    // ----- Shout-out wall -----
    function renderShouts(rows) {
      var ul = $("shout-list");
      ul.textContent = "";
      if (!rows.length) {
        ul.appendChild(el("li", "empty", "No notes yet."));
        return;
      }
      rows.forEach(function (s) {
        var li = el("li", "shout");
        li.appendChild(el("p", "shout-text", s.body));
        if (s.shoutout_reactions) li.appendChild(reactionBar(s));   // only once the reactions table exists
        var foot = el("div", "shout-foot");
        var by = el("span", "shout-by", nameOf(s.author_id));
        by.appendChild(el("small", null, when(s.created_at)));
        foot.appendChild(by);
        if (me && s.author_id === me.id) {
          var del = el("button", "link-btn danger", "Delete");
          del.type = "button";
          del.addEventListener("click", function () {
            del.disabled = true;
            sb.from("shoutouts").delete().eq("id", s.id).then(function (r) {
              if (r.error) { del.disabled = false; setMsg($("shout-msg"), "Couldn't delete that one.", "error"); }
              else loadShouts();
            });
          });
          foot.appendChild(del);
        }
        li.appendChild(foot);
        ul.appendChild(li);
      });
    }

    function loadShouts() {
      return sb.from("shoutouts")
        .select("id, author_id, body, created_at, shoutout_reactions(emoji, user_id)")
        .order("created_at", { ascending: false }).limit(50)
        .then(function (r) {
          if (r.error) {
            // Reactions table may not exist yet: fall back to plain shout-outs.
            return sb.from("shoutouts").select("id, author_id, body, created_at")
              .order("created_at", { ascending: false }).limit(50).then(function (r2) {
                if (r2.error) { $("shout-panel").hidden = true; return; }
                renderShouts(r2.data || []);
                $("shout-panel").hidden = false;
              });
          }
          renderShouts(r.data || []);
          $("shout-panel").hidden = false;
          stamp("home");
        });
    }

    function initShoutForm() {
      var ta = $("shout-body"), count = $("shout-count"), sbtn = $("shout-btn"), smsg = $("shout-msg");
      ta.addEventListener("input", function () { count.textContent = ta.value.length + " / 280"; });
      $("shout-form").addEventListener("submit", function (e) {
        e.preventDefault();
        var body = ta.value.trim();
        if (!body) { setMsg(smsg, "Write something first.", "error"); return; }
        sbtn.disabled = true;
        setMsg(smsg, "Posting…", "info");
        sb.from("shoutouts").insert({ body: body }).then(function (r) {
          sbtn.disabled = false;
          if (r.error) { setMsg(smsg, "Couldn't post that. Try again.", "error"); return; }
          ta.value = ""; count.textContent = "0 / 280";
          setMsg(smsg, "", "");
          if (!reducedMotion() && typeof confettiBurst === "function") {
            var rect = sbtn.getBoundingClientRect();
            confettiBurst(rect.left + rect.width / 2, rect.top);
          }
          loadShouts();
        }).catch(function () {
          sbtn.disabled = false;
          setMsg(smsg, "Couldn't reach the server.", "error");
        });
      });
    }

    // ----- Exec to-do board -----
    var PRIORITIES = [["high", "High"], ["medium", "Medium"], ["low", "Low"]];
    var PRANK = { high: 0, medium: 1, low: 2 };
    var BASE_COLS = "id, title, assignee_id, status, due_date, created_by, created_at, completed_at";
    var hasExtras = true;       // false until the priority / event columns exist in the database
    var groupByEvent = true;
    var eventNames = [];        // event names from the public events Sheet
    var eventDates = {};        // name -> YYYY-MM-DD
    var eventInfo = {};         // name -> { date, time, location }
    var hasOffset = false;      // true once the to-do upgrade SQL has run (In progress status + relative due dates)
    var tview = "list";         // list | board | cal | event | person
    var onlyMine = false;       // "Only my tasks" for the board / calendar / event / person views
    var calMonth = null;        // first day of the month shown in the calendar
    var calSel = "";            // YYYY-MM-DD selected in the calendar
    try {
      var savedView = localStorage.getItem("mcc_tview");
      if (/^(list|board|cal|event|person)$/.test(savedView || "")) tview = savedView;
    } catch (e) { /* ignore */ }

    function toYMD(d) {
      return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    }
    function parseYMD(x) { return new Date(x + "T00:00:00"); }
    function shiftYMD(x, days) { var d = parseYMD(x); d.setDate(d.getDate() + days); return toYMD(d); }
    function daysFrom(x) { return Math.round((parseYMD(x) - parseYMD(localToday())) / 86400000); }
    function countdownText(x) {
      var n = daysFrom(x);
      if (n === 0) return "Today";
      if (n === 1) return "Tomorrow";
      if (n === -1) return "Yesterday";
      var a = Math.abs(n), txt = a <= 45 ? a + " days" : Math.round(a / 7) + " weeks";
      return n > 0 ? "in " + txt : txt + " ago";
    }
    function countdownClass(x) { var n = daysFrom(x); return n < 0 ? "past" : n <= 7 ? "soon" : "later"; }
    function longDay(x) {
      var d = parseYMD(x);
      return isNaN(d) ? x : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
    }
    // A task's real due date: relative ("3 days before the picnic") follows the event's date in the Sheet.
    function dueOf(t) {
      if (hasOffset && t.due_offset != null && t.event_name && eventInfo[t.event_name] && eventInfo[t.event_name].date) {
        return shiftYMD(eventInfo[t.event_name].date, -t.due_offset);
      }
      return t.due_date || "";
    }
    var query = "";             // search box text (List, Board and Calendar views)
    var collapsedGroups = {};   // event name -> true while its group is folded away in the List view
    function matchesQuery(t) {
      if (!query) return true;
      var hay = (t.title + " " + (t.event_name || "") + " " + (t.assignee_id ? nameOf(t.assignee_id) : "unassigned")).toLowerCase();
      return query.toLowerCase().split(/\s+/).every(function (w) { return hay.indexOf(w) !== -1; });
    }
    function pool() {
      var l = onlyMine && me ? todos.filter(function (t) { return t.assignee_id === me.id; }) : todos;
      return query ? l.filter(matchesQuery) : l;
    }

    function fillAssignee(select, selectedId) {
      select.textContent = "";
      var none = el("option", null, "Unassigned");
      none.value = "";
      select.appendChild(none);
      team.forEach(function (p) {
        var o = el("option", null, p.display_name + (me && p.id === me.id ? " (me)" : ""));
        o.value = p.id;
        select.appendChild(o);
      });
      select.value = selectedId || "";
    }

    function fillPriority(select, value) {
      select.textContent = "";
      PRIORITIES.forEach(function (p) {
        var o = el("option", null, p[1]);
        o.value = p[0];
        select.appendChild(o);
      });
      select.value = PRANK.hasOwnProperty(value) ? value : "medium";
    }

    // Event names we can suggest: the Sheet's events plus any already used on a task.
    function knownEvents() {
      var seen = {}, out = [];
      function add(n) { n = (n || "").trim(); if (n && !seen[n]) { seen[n] = 1; out.push(n); } }
      eventNames.forEach(add);
      todos.forEach(function (t) { add(t.event_name); });
      return out;
    }

    function refreshEventList() {
      var dl = $("todo-events");
      if (!dl) return;
      dl.textContent = "";
      knownEvents().forEach(function (n) {
        var o = document.createElement("option");
        o.value = n;
        dl.appendChild(o);
      });
    }

    function loadSheetEvents() {
      // site.js owns the Sheet: fresh copy if Google answers, else this browser's last copy, else the bundled one.
      if (typeof fetchCSVText !== "function" || typeof safeParse !== "function" || typeof EVENTS_CSV_URL === "undefined") return Promise.resolve();
      var fallback = (typeof readCachedCSV === "function" && readCachedCSV(EVENTS_CSV_URL)) ||
        (typeof FALLBACK_EVENTS_CSV !== "undefined" ? FALLBACK_EVENTS_CSV : "");
      return fetchCSVText(EVENTS_CSV_URL).then(function (text) {
        var sp = splitEvents(safeParse(text || fallback));
        eventNames = []; eventDates = {}; eventInfo = {};
        nextEvent = sp.upcoming[0] || null;
        renderHomeEvent();
        sp.upcoming.concat(sp.past.slice(0, 12)).forEach(function (e) {
          var n = (e.name || "").trim();
          if (n) {
            eventNames.push(n); eventDates[n] = e.date || "";
            eventInfo[n] = { date: e.date || "", time: (e.time || "").trim(), location: (e.location || "").trim() };
          }
        });
      }).catch(function () { /* suggestions are optional */ });
    }

    function patchTodo(id, fields, ctrl) {
      if (ctrl) ctrl.disabled = true;
      sb.from("todos").update(fields).eq("id", id).then(function (r) {
        if (r.error) {
          if (ctrl) ctrl.disabled = false;
          setMsg($("todo-msg"), fields.status === "doing"
            ? "Couldn't move that task. 'In progress' needs the to-do upgrade SQL to be run in Supabase first."
            : "Couldn't update that task.", "error");
        } else {
          setMsg($("todo-msg"), "", "");
          loadTodos();
        }
      });
    }

    // Open tasks: highest priority first, then soonest due date, then newest. Done: most recent first.
    function sortTodos(list) {
      return list.slice().sort(function (a, b) {
        if (a.status === "done" || b.status === "done") {
          return String(b.completed_at || "").localeCompare(String(a.completed_at || ""));
        }
        var pa = PRANK.hasOwnProperty(a.priority) ? PRANK[a.priority] : 1;
        var pb = PRANK.hasOwnProperty(b.priority) ? PRANK[b.priority] : 1;
        if (pa !== pb) return pa - pb;
        var da = dueOf(a) || "9999-12-31", db2 = dueOf(b) || "9999-12-31";
        if (da !== db2) return da < db2 ? -1 : 1;
        return String(b.created_at).localeCompare(String(a.created_at));
      });
    }

    // Events with a known date first (soonest first), then other events A-Z, "No event" last.
    function groupTodos(list) {
      var map = {}, order = [];
      list.forEach(function (t) {
        var k = (hasExtras && t.event_name) || "";
        if (!map[k]) { map[k] = []; order.push(k); }
        map[k].push(t);
      });
      order.sort(function (a, b) {
        if (a === "" || b === "") return a === "" ? 1 : -1;
        var da = eventDates[a] || "9999-99-99", db2 = eventDates[b] || "9999-99-99";
        if (da !== db2) return da < db2 ? -1 : 1;
        return a.localeCompare(b);
      });
      return order.map(function (k) { return { name: k, items: map[k] }; });
    }

    // Compact one-line row; the edit controls open on demand (and stay open across refreshes).
    var expanded = {};          // task id -> true while its edit panel is open
    function initials(name) {
      var p = String(name || "").replace(/\(me\)/i, "").trim().split(/\s+/);
      return ((p[0] || "?").charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : "")).toUpperCase();
    }

    function buildEditPanel(t, today) {
      var isDone = t.status === "done";
      var due = dueOf(t);
      var box = el("div", "tedit");

      var titleIn = el("input", "t-title-in");
      titleIn.type = "text"; titleIn.maxLength = 200; titleIn.value = t.title;
      titleIn.setAttribute("aria-label", "Task");
      function saveTitle() {
        var v = titleIn.value.trim();
        if (v && v !== t.title) patchTodo(t.id, { title: v }, titleIn);
        else titleIn.value = t.title;
      }
      titleIn.addEventListener("change", saveTitle);
      titleIn.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); titleIn.blur(); } });
      box.appendChild(titleIn);

      var grid = el("div", "tgrid");
      function field(label, ctl) {
        var l = el("label", "tfield");
        l.appendChild(el("span", null, label));
        l.appendChild(ctl);
        grid.appendChild(l);
      }
      var sel = el("select", "todo-assign");
      fillAssignee(sel, t.assignee_id);
      sel.addEventListener("change", function () { patchTodo(t.id, { assignee_id: sel.value || null }, sel); });
      field("Owner", sel);

      if (hasExtras) {
        var pr = el("select", "todo-assign");
        fillPriority(pr, t.priority);
        pr.addEventListener("change", function () { patchTodo(t.id, { priority: pr.value }, pr); });
        field("Priority", pr);

        var ev = el("select", "todo-assign");
        var none = el("option", null, "No event");
        none.value = "";
        ev.appendChild(none);
        knownEvents().forEach(function (n) { var o = el("option", null, n); o.value = n; ev.appendChild(o); });
        ev.value = t.event_name || "";
        ev.addEventListener("change", function () { patchTodo(t.id, { event_name: ev.value || null }, ev); });
        field("Event", ev);
      }

      var dIn = el("input", "todo-assign");
      dIn.type = "date";
      dIn.value = due;
      dIn.addEventListener("change", function () {
        var f = { due_date: dIn.value || null };
        if (hasOffset) f.due_offset = null;     // a hand-picked date replaces any "days before the event" rule
        patchTodo(t.id, f, dIn);
      });
      field("Due", dIn);
      box.appendChild(grid);

      if (hasOffset && t.due_offset != null && t.event_name && due) {
        box.appendChild(el("p", "meta t-note", (t.due_offset === 0 ? "Due on the event day" : "Due " + t.due_offset + (t.due_offset === 1 ? " day" : " days") + " before the event") + ", so it follows the event's date. Picking a date above makes it fixed."));
      }

      var foot = el("div", "t-foot");
      var info = isDone && t.completed_at ? "Done " + when(t.completed_at)
        : t.created_by ? "Added by " + nameOf(t.created_by) + (t.created_at ? " · " + when(t.created_at) : "") : "";
      if (info) foot.appendChild(el("span", "meta", info));
      var acts = el("div", "t-acts");
      if (hasOffset && !isDone) {
        var go = el("button", "link-btn", t.status === "doing" ? "Pause" : "Start");
        go.type = "button";
        go.addEventListener("click", function () { patchTodo(t.id, { status: t.status === "doing" ? "open" : "doing", completed_at: null }, go); });
        acts.appendChild(go);
      }
      if (!isDone && me && t.assignee_id !== me.id) {
        var take = el("button", "link-btn", t.assignee_id ? "Take it" : "I'll do it");
        take.type = "button";
        take.addEventListener("click", function () { patchTodo(t.id, { assignee_id: me.id }, take); });
        acts.appendChild(take);
      }
      if (me && t.created_by === me.id) {
        var del = el("button", "link-btn danger", "Delete");
        del.type = "button";
        del.addEventListener("click", function () {
          del.disabled = true;
          sb.from("todos").delete().eq("id", t.id).then(function (r) {
            if (r.error) { del.disabled = false; setMsg($("todo-msg"), "Couldn't delete that task.", "error"); }
            else { delete expanded[t.id]; loadTodos(); }
          });
        });
        acts.appendChild(del);
      }
      foot.appendChild(acts);
      box.appendChild(foot);
      return box;
    }

    // opts: hideEvent (the event is already shown by a heading), hideWho (the owner is already shown by a heading)
    function todoItem(t, today, opts) {
      opts = opts || {};
      var isDone = t.status === "done";
      var due = dueOf(t);
      var overdue = !isDone && due && due < today;
      var prioKey = PRANK.hasOwnProperty(t.priority) ? t.priority : "medium";
      var li = el("li", "todo" + (isDone ? " done" : "") + (overdue ? " overdue" : "") + (t.status === "doing" ? " doing" : ""));

      var row = el("div", "trow");
      var cb = el("input");
      cb.type = "checkbox";
      cb.checked = isDone;
      cb.setAttribute("aria-label", (isDone ? "Reopen: " : "Mark done: ") + t.title);
      cb.addEventListener("change", function () {
        patchTodo(t.id, cb.checked
          ? { status: "done", completed_at: new Date().toISOString() }
          : { status: "open", completed_at: null }, cb);
        if (cb.checked && !reducedMotion() && typeof confettiBurst === "function") {
          var rect = cb.getBoundingClientRect();
          confettiBurst(rect.left + rect.width / 2, rect.top);
        }
      });
      row.appendChild(cb);

      var name = el("button", "t-name", t.title);
      name.type = "button";
      name.title = t.title;
      var isOpen = !!expanded[t.id];
      name.setAttribute("aria-expanded", String(isOpen));
      row.appendChild(name);

      var chips = el("span", "t-chips");
      if (t.status === "doing") chips.appendChild(el("span", "pill-doing", "Doing"));
      if (hasExtras && !isDone && prioKey !== "medium") chips.appendChild(el("span", "tchip prio-" + prioKey, prioKey === "high" ? "High" : "Low"));
      if (hasExtras && t.event_name && !opts.hideEvent) chips.appendChild(el("span", "tchip ev", t.event_name));
      if (due && !isDone) chips.appendChild(el("span", "tchip due" + (overdue ? " late" : ""), (overdue ? "Overdue · " : "") + dueLabel(due)));
      if (!opts.hideWho) {
        var who = t.assignee_id ? nameOf(t.assignee_id) : "";
        var av = el("span", "avatar" + (who ? "" : " none"), who ? initials(who) : "");
        av.title = who || "Unassigned";
        av.setAttribute("aria-label", who ? "Owner: " + who : "Unassigned");
        chips.appendChild(av);
      }
      row.appendChild(chips);

      var chev = el("button", "t-chev", "▾");
      chev.type = "button";
      chev.setAttribute("aria-label", "Details for: " + t.title);
      chev.setAttribute("aria-expanded", String(isOpen));
      row.appendChild(chev);
      li.appendChild(row);

      var panel = null;
      function sync() {
        var open = !!expanded[t.id];
        li.classList.toggle("open", open);
        name.setAttribute("aria-expanded", String(open));
        chev.setAttribute("aria-expanded", String(open));
        if (open && !panel) { panel = buildEditPanel(t, today); li.appendChild(panel); }
        if (panel) panel.hidden = !open;
      }
      function toggle() { expanded[t.id] = !expanded[t.id]; if (!expanded[t.id]) delete expanded[t.id]; sync(); }
      name.addEventListener("click", toggle);
      chev.addEventListener("click", toggle);
      sync();
      return li;
    }

    function renderList() {
      var today = localToday();
      var mineAll = todos.filter(function (t) { return t.status !== "done" && me && t.assignee_id === me.id; });
      var base = onlyMine && me ? todos.filter(function (t) { return t.assignee_id === me.id; }) : todos;
      var open = base.filter(function (t) { return t.status !== "done"; });
      var done = base.filter(function (t) { return t.status === "done"; });
      $("n-open").textContent = open.length;
      $("n-done").textContent = done.length;
      renderHomeTasks(mineAll, today);
      if (todoFilter !== "done") todoFilter = "open";

      document.querySelectorAll("#todo-panel .chip[data-filter]").forEach(function (c) {
        c.classList.toggle("on", c.getAttribute("data-filter") === todoFilter);
      });

      var shown = todoFilter === "done" ? done.slice(0, 30) : open;
      var total = shown.length;
      if (query) shown = shown.filter(matchesQuery);
      shown = sortTodos(shown);

      var ul = $("todo-list");
      ul.textContent = "";
      if (!shown.length) {
        ul.appendChild(el("li", "empty",
          query ? "No tasks match \u201C" + query + "\u201D." :
          todoFilter === "done" ? "Nothing ticked off yet." :
          onlyMine ? "Nothing assigned to you." : "No open tasks."));
        return;
      }

      if (hasExtras && groupByEvent) {
        groupTodos(shown).forEach(function (g) {
          var key = g.name || "";
          var folded = !query && !!collapsedGroups[key];
          var head = el("li", "group-head");
          var hb = el("button", "gh-btn");
          hb.type = "button";
          hb.setAttribute("aria-expanded", String(!folded));
          hb.appendChild(el("span", "gh-chev", folded ? "\u25B8" : "\u25BE"));
          hb.appendChild(el("h3", null, g.name || "No event"));
          var sub = [];
          if (g.name && eventDates[g.name]) sub.push(dueLabel(eventDates[g.name]) + " (" + countdownText(eventDates[g.name]).toLowerCase() + ")");
          sub.push(g.items.length + (g.items.length === 1 ? " task" : " tasks"));
          hb.appendChild(el("span", "gh-sub", sub.join(" \u00B7 ")));
          hb.addEventListener("click", function () {
            if (collapsedGroups[key]) delete collapsedGroups[key]; else collapsedGroups[key] = true;
            renderList();
          });
          head.appendChild(hb);
          ul.appendChild(head);
          if (!folded) g.items.forEach(function (t) { ul.appendChild(todoItem(t, today, { hideEvent: true })); });
        });
      } else {
        shown.forEach(function (t) { ul.appendChild(todoItem(t, today)); });
      }
      if (todoFilter === "done" && !query && done.length > 30) {
        ul.appendChild(el("li", "empty", "Showing the 30 most recent."));
      }
    }

    // ----- Home -----
    // Home is a work list built from what the other screens already load: my open tasks,
    // the next event with its registrations, and questions still waiting for a reply.
    var nextEvent = null;       // soonest upcoming row of the public events Sheet
    var HOME_TASKS_MAX = 6;
    var addOnArrival = false;   // "Add a task" on Home: open the new-task form on arriving at Tasks

    function renderHomeTasks(mine, today) {
      var ul = $("home-tasks"), far = "9999-12-31";
      var rows = mine.slice().sort(function (a, b) { return (dueOf(a) || far).localeCompare(dueOf(b) || far); });
      ul.textContent = "";
      rows.slice(0, HOME_TASKS_MAX).forEach(function (t) { ul.appendChild(todoItem(t, today, { hideWho: true })); });
      ul.hidden = !rows.length;
      $("home-tasks-empty").hidden = rows.length > 0;
      var n = $("nav-n-tasks");
      n.textContent = String(rows.length);
      n.hidden = !rows.length;
    }

    function daysAway(ymd) {
      var a = new Date(localToday() + "T00:00:00"), b = new Date(ymd + "T00:00:00");
      var d = Math.round((b - a) / 86400000);
      return isNaN(d) || d < 0 ? "" : d === 0 ? "Today" : d === 1 ? "Tomorrow" : "In " + d + " days";
    }

    function homeEventId() {
      if (!nextEvent) return "";
      return typeof registrationId === "function" ? (registrationId(nextEvent) || "") : "";
    }

    function renderHomeEvent() {
      var box = $("home-event");
      box.hidden = !nextEvent;
      if (nextEvent) {
        var onSite = String(nextEvent.link || "").trim().toLowerCase() === "site";
        var id = homeEventId();
        var all = regs.filter(function (r) { return id && r.event_id === id; });
        $("home-event-name").textContent = (nextEvent.name || "").trim();
        $("home-event-when").textContent = nextEvent.date ? daysAway(nextEvent.date) : "";
        $("home-event-info").textContent = [nextEvent.date ? dueLabel(nextEvent.date) : "", (nextEvent.time || "").trim(), (nextEvent.location || "").trim()]
          .filter(Boolean).join(" \u00b7 ");
        var stats = $("home-event-stats"), show = onSite || all.length > 0;
        stats.textContent = "";
        if (show) {
          var members = all.filter(function (r) { return r.user_id; }).length;
          [[all.length, "Registered"], [members, "Members"], [all.length - members, "Guests"]].forEach(function (s) {
            var b = el("div", "reg-stat"); b.appendChild(el("b", null, String(s[0]))); b.appendChild(el("span", null, s[1])); stats.appendChild(b);
          });
        }
        stats.hidden = !show;
        $("home-event-open").hidden = !show;
      }
      syncHomeSide();
    }

    function renderHomeQuestions() {
      var open = qs.filter(function (q) { return q.status === "open"; });
      var ul = $("home-q-list");
      ul.textContent = "";
      open.slice(0, 3).forEach(function (q) {
        var li = el("li"), a = el("a", null, q.question);
        a.href = "#questions";
        a.appendChild(el("small", null, "Asked " + when(q.created_at)));
        li.appendChild(a);
        ul.appendChild(li);
      });
      $("home-q").hidden = !open.length;
      var n = $("nav-n-questions");
      n.textContent = String(open.length);
      n.hidden = !open.length;
      syncHomeSide();
    }

    // With nothing in the right-hand column, the left one takes the full width.
    function syncHomeSide() {
      $("home-grid").classList.toggle("solo", $("home-event").hidden && $("home-q").hidden);
    }

    function initHome() {
      $("home-date").textContent = new Date().toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
      $("home-add-task").addEventListener("click", function () {
        addOnArrival = true;        // showView opens the form once the Tasks screen is up
        navigate("todo");
      });
      $("home-event-open").addEventListener("click", function () {
        var id = homeEventId();
        if (id) regEvent = id;
        navigate("registrations");
      });
      // The note box grows with what's typed instead of scrolling inside itself.
      var ta = $("shout-body");
      ta.addEventListener("input", function () { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + 2 + "px"; });
    }

    function loadTodos() {
      function finish(data) {
        todos = data || [];
        $("todo-panel").classList.toggle("no-extras", !hasExtras);
        $("todo-panel").classList.toggle("no-offset", !hasOffset);
        refreshEventList();
        renderTodos();
        $("todo-panel").hidden = false;
        $("todo-missing").hidden = true;
        stamp("todo");
      }
      function q(cols) { return sb.from("todos").select(cols).order("created_at", { ascending: false }).limit(300); }
      // Newest schema first, then fall back so an older database keeps working.
      return q(BASE_COLS + ", priority, event_name, due_offset").then(function (r) {
        if (!r.error) { hasExtras = true; hasOffset = true; return finish(r.data); }
        return q(BASE_COLS + ", priority, event_name").then(function (r2) {
          if (!r2.error) { hasExtras = true; hasOffset = false; return finish(r2.data); }
          return q(BASE_COLS).then(function (r3) {
            if (r3.error) { $("todo-panel").hidden = true; $("todo-missing").hidden = false; return; }
            hasExtras = false; hasOffset = false;
            finish(r3.data);
          });
        });
      });
    }

    // =====================================================================
    //  To-do views: board, calendar, by event, by person
    // =====================================================================
    function renderTodos() {
      renderList();           // also keeps the counts and the Home task number up to date
      syncViewTabs();
      if (tview === "board") renderBoard();
      else if (tview === "cal") renderCal();
      else if (tview === "event") renderByEvent();
      else if (tview === "person") renderByPerson();
    }

    function syncViewTabs() {
      document.querySelectorAll(".vtab").forEach(function (b) {
        var on = b.getAttribute("data-tv") === tview;
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", String(on));
      });
      ["list", "board", "cal", "event", "person"].forEach(function (v) { $("tv-" + v).hidden = v !== tview; });
      $("todo-filters").hidden = tview !== "list";
      $("group-wrap").hidden = tview !== "list";
      $("todo-search-wrap").hidden = tview === "event" || tview === "person";
    }

    function titleCase(w) { return w.charAt(0).toUpperCase() + w.slice(1); }
    function pad(n) { return String(n).padStart(2, "0"); }
    function setFormOpen(open) {            // the extra fields (event, owner, priority, due)
      $("todo-form").classList.toggle("open", open);
      var b = $("todo-more");
      b.setAttribute("aria-expanded", String(open));
      b.textContent = open ? "Fewer options" : "More options";
    }
    function showAddForm(show, eventName) {   // the whole "new task" card; closed unless asked for
      var f = $("todo-form");
      f.hidden = !show;
      $("todo-new").setAttribute("aria-expanded", String(show));
      $("todo-new").hidden = show;
      if (show) {
        if (eventName != null && $("todo-event")) { $("todo-event").value = eventName; setFormOpen(true); }
        f.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "nearest" });
        $("todo-title-input").focus({ preventScroll: true });
      } else {
        $("todo-title-input").value = "";
        setFormOpen(false);
        setMsg($("todo-msg"), "", "");
        $("todo-new").focus({ preventScroll: true });
      }
    }
    function focusAddForm(eventName) { showAddForm(true, eventName); }

    // ----- Board (kanban) -----
    var BOARD_COLS = [["open", "To do"], ["doing", "In progress"], ["done", "Done"]];
    function statusOf(t) { return t.status === "doing" || t.status === "done" ? t.status : "open"; }

    function moveTodo(t, to) {
      if (statusOf(t) === to) return;
      if (to === "doing" && !hasOffset) {
        setMsg($("todo-msg"), "'In progress' needs the one-time to-do upgrade SQL in Supabase first.", "error");
        renderTodos();
        return;
      }
      patchTodo(t.id, { status: to, completed_at: to === "done" ? new Date().toISOString() : null });
    }

    function boardCard(t, today) {
      var due = dueOf(t), isDone = t.status === "done", overdue = !isDone && due && due < today;
      var c = el("div", "bcard" + (overdue ? " overdue" : "") + (isDone ? " done" : ""));
      c.draggable = true;
      c.appendChild(el("div", "bc-title", t.title));
      var m = el("div", "bc-meta");
      if (hasExtras) {
        var p = PRANK.hasOwnProperty(t.priority) ? t.priority : "medium";
        m.appendChild(el("span", "bchip prio prio-" + p, titleCase(p)));
        if (t.event_name) m.appendChild(el("span", "bchip ev", t.event_name));
      }
      if (due) m.appendChild(el("span", "bchip due" + (overdue ? " late" : ""), (overdue ? "Overdue · " : "") + dueLabel(due)));
      c.appendChild(m);
      var foot = el("div", "bc-foot");
      foot.appendChild(el("span", "bc-who", t.assignee_id ? nameOf(t.assignee_id) : "Unassigned"));
      var st = el("select", "todo-assign");
      st.setAttribute("aria-label", "Status of: " + t.title);
      BOARD_COLS.forEach(function (cn) {
        var o = el("option", null, cn[1]);
        o.value = cn[0];
        if (cn[0] === "doing" && !hasOffset) o.disabled = true;
        st.appendChild(o);
      });
      st.value = statusOf(t);
      st.addEventListener("change", function () { moveTodo(t, st.value); });
      foot.appendChild(st);
      c.appendChild(foot);
      c.addEventListener("dragstart", function (e) {
        e.dataTransfer.setData("text/plain", String(t.id));
        e.dataTransfer.effectAllowed = "move";
        c.classList.add("dragging");
      });
      c.addEventListener("dragend", function () { c.classList.remove("dragging"); });
      return c;
    }

    function renderBoard() {
      var host = $("tv-board");
      host.textContent = "";
      if (!hasOffset) {
        host.appendChild(el("p", "meta v-note", "'In progress' needs a one-time database upgrade. Until then you can still move tasks between To do and Done."));
      }
      var today = localToday(), list = pool();
      var wrap = el("div", "board");
      BOARD_COLS.forEach(function (cn) {
        var items = sortTodos(list.filter(function (t) { return statusOf(t) === cn[0]; }));
        var shown = cn[0] === "done" ? items.slice(0, 25) : items;
        var col = el("section", "bcol");
        col.setAttribute("data-status", cn[0]);
        var head = el("div", "bcol-head");
        head.appendChild(el("h3", null, cn[1]));
        head.appendChild(el("span", "bcount", String(items.length)));
        col.appendChild(head);
        var body = el("div", "bcol-body");
        if (!shown.length) body.appendChild(el("p", "empty", cn[0] === "done" ? "Nothing finished yet." : "Nothing here."));
        shown.forEach(function (t) { body.appendChild(boardCard(t, today)); });
        if (items.length > shown.length) body.appendChild(el("p", "meta", "+ " + (items.length - shown.length) + " older done tasks"));
        body.addEventListener("dragover", function (e) { e.preventDefault(); col.classList.add("over"); });
        body.addEventListener("dragleave", function () { col.classList.remove("over"); });
        body.addEventListener("drop", function (e) {
          e.preventDefault();
          col.classList.remove("over");
          var id = e.dataTransfer.getData("text/plain");
          var t = todos.filter(function (x) { return String(x.id) === id; })[0];
          if (t) moveTodo(t, cn[0]);
        });
        col.appendChild(body);
        wrap.appendChild(col);
      });
      host.appendChild(wrap);
    }

    // ----- By event -----
    function taskList(tasks, today, opts) {
      var ul = el("ul", "todo-list");
      sortTodos(tasks).forEach(function (t) { ul.appendChild(todoItem(t, today, opts)); });
      return ul;
    }

    function eventCard(name, e, today) {
      var card = el("section", "ecard");
      var head = el("div", "ec-head");
      var tl = el("div");
      tl.appendChild(el("h3", null, name || "No event"));
      if (e && e.date) {
        var bits = [longDay(e.date)];
        if (e.info.time) bits.push(e.info.time);
        if (e.info.location) bits.push(e.info.location);
        tl.appendChild(el("p", "meta", bits.join(" · ")));
      }
      head.appendChild(tl);
      if (e && e.date) head.appendChild(el("span", "cd " + countdownClass(e.date), countdownText(e.date)));
      card.appendChild(head);

      var all = e ? e.tasks : [];
      var doneAll = all.filter(function (t) { return t.status === "done"; });
      if (all.length) {
        var pct = Math.round(100 * doneAll.length / all.length);
        var prog = el("div", "prog");
        prog.setAttribute("role", "progressbar");
        prog.setAttribute("aria-valuemin", "0"); prog.setAttribute("aria-valuemax", "100"); prog.setAttribute("aria-valuenow", String(pct));
        prog.setAttribute("aria-label", doneAll.length + " of " + all.length + " tasks done");
        var bar = el("i");
        bar.style.width = pct + "%";
        prog.appendChild(bar);
        card.appendChild(prog);
        card.appendChild(el("p", "meta prog-text", doneAll.length + " of " + all.length + " done"));
      }
      var open = all.filter(function (t) { return t.status !== "done" && (!onlyMine || (me && t.assignee_id === me.id)); });
      if (open.length) card.appendChild(taskList(open, today, { hideEvent: true }));
      else if (!all.length) {
        card.appendChild(el("p", "empty", "No tasks yet."));
      } else if (all.every(function (t) { return t.status === "done"; })) {
        card.appendChild(el("p", "empty", "Everything is done."));
      } else {
        card.appendChild(el("p", "empty", "Nothing open for you here."));
      }
      if (name) {
        var add = el("button", "link-btn ec-add", "Add a task for this event");
        add.type = "button";
        add.addEventListener("click", function () { focusAddForm(name); });
        card.appendChild(add);
      }
      if (doneAll.length) {
        var det = el("details", "ec-done");
        det.appendChild(el("summary", null, doneAll.length + " done"));
        det.appendChild(taskList(doneAll, today, { hideEvent: true }));
        card.appendChild(det);
      }
      return card;
    }

    function renderByEvent() {
      var host = $("tv-event");
      host.textContent = "";
      if (!hasExtras) {
        host.appendChild(el("p", "meta v-note", "Linking tasks to events needs the priority and event upgrade SQL. Run it in Supabase, then refresh."));
        return;
      }
      var today = localToday();
      var byEvent = {};
      todos.forEach(function (t) { var k = (t.event_name || "").trim(); (byEvent[k] = byEvent[k] || []).push(t); });
      var names = {};
      Object.keys(byEvent).forEach(function (k) { if (k) names[k] = 1; });
      Object.keys(eventInfo).forEach(function (n) { var d = eventInfo[n].date; if (d && d >= today) names[n] = 1; });
      var list = Object.keys(names).map(function (n) {
        var i = eventInfo[n] || {};
        return { name: n, date: i.date || "", info: i, tasks: byEvent[n] || [] };
      });
      function openN(e) { return e.tasks.filter(function (t) { return t.status !== "done"; }).length; }
      function byDate(a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : a.name.localeCompare(b.name); }
      var upcoming = list.filter(function (e) { return e.date && e.date >= today; }).sort(byDate);
      var undated = list.filter(function (e) { return !e.date; }).sort(function (a, b) { return a.name.localeCompare(b.name); });
      var past = list.filter(function (e) { return e.date && e.date < today && openN(e) > 0; }).sort(function (a, b) { return byDate(b, a); });

      function section(title, items) {
        if (!items.length) return;
        host.appendChild(el("h2", "h-sub", title));
        var grid = el("div", "egrid");
        items.forEach(function (e) { grid.appendChild(eventCard(e.name, e, today)); });
        host.appendChild(grid);
      }
      section("Upcoming events", upcoming);
      section("Not on the calendar", undated);
      section("Past events with open tasks", past);
      var loose = byEvent[""] || [];
      if (loose.length) {
        host.appendChild(el("h2", "h-sub", "No event"));
        var g2 = el("div", "egrid");
        g2.appendChild(eventCard("", { date: "", info: {}, tasks: loose }, today));
        host.appendChild(g2);
      }
      if (!host.firstChild) host.appendChild(el("p", "empty", "No events or tasks yet."));
    }

    // ----- By person -----
    function renderByPerson() {
      var host = $("tv-person");
      host.textContent = "";
      var today = localToday();
      var people = team.slice().sort(function (a, b) {
        if (me && a.id === me.id) return -1;
        if (me && b.id === me.id) return 1;
        return a.display_name.localeCompare(b.display_name);
      }).map(function (p) {
        return { id: p.id, name: p.display_name + (me && p.id === me.id ? " (me)" : ""), role: p.role, tasks: todos.filter(function (t) { return t.assignee_id === p.id; }) };
      });
      var nobody = todos.filter(function (t) { return !t.assignee_id; });
      if (nobody.length) people.push({ id: "", name: "Unassigned", role: "", tasks: nobody });
      if (onlyMine && me) people = people.filter(function (g) { return g.id === me.id; });
      function openOf(g) { return g.tasks.filter(function (t) { return t.status !== "done"; }); }
      var most = Math.max(1, Math.max.apply(null, people.map(function (g) { return openOf(g).length; }).concat([1])));

      var grid = el("div", "pgrid");
      people.forEach(function (g) {
        var open = openOf(g), done = g.tasks.length - open.length;
        var late = open.filter(function (t) { var d = dueOf(t); return d && d < today; }).length;
        var card = el("section", "pcard");
        var head = el("div", "pc-head");
        var left = el("div");
        left.appendChild(el("h3", null, g.name));
        if (g.role) left.appendChild(el("span", "pc-role", g.role));
        head.appendChild(left);
        var counts = el("div", "pc-counts");
        counts.appendChild(el("b", null, String(open.length)));
        counts.appendChild(document.createTextNode(" open"));
        if (late) counts.appendChild(el("span", "late-badge", late + " overdue"));
        head.appendChild(counts);
        card.appendChild(head);
        var load = el("div", "prog load");
        var bar = el("i");
        bar.style.width = Math.round(100 * open.length / most) + "%";
        load.appendChild(bar);
        card.appendChild(load);
        if (!open.length) {
          card.appendChild(el("p", "empty", g.tasks.length ? "All caught up." : "Nothing assigned."));
        } else {
          card.appendChild(taskList(sortTodos(open).slice(0, 5), today, { hideWho: true }));
          if (open.length > 5) {
            var det = el("details", "ec-done");
            det.appendChild(el("summary", null, (open.length - 5) + " more open"));
            det.appendChild(taskList(sortTodos(open).slice(5), today, { hideWho: true }));
            card.appendChild(det);
          }
        }
        if (done) card.appendChild(el("p", "meta", done + " done"));
        grid.appendChild(card);
      });
      host.appendChild(grid);
      if (!people.length) host.appendChild(el("p", "empty", "Nothing to show."));
    }

    // ----- Calendar -----
    var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    function renderCal() {
      var host = $("tv-cal");
      host.textContent = "";
      var today = localToday();
      if (!calMonth) { var n = new Date(); calMonth = new Date(n.getFullYear(), n.getMonth(), 1); }
      if (!calSel) calSel = today;
      var y = calMonth.getFullYear(), m = calMonth.getMonth();

      var head = el("div", "cal-head");
      function nav(label, text, fn) {
        var b = el("button", "cal-nav", text);
        b.type = "button";
        b.setAttribute("aria-label", label);
        b.addEventListener("click", fn);
        return b;
      }
      head.appendChild(nav("Previous month", "\u2039", function () { calMonth = new Date(y, m - 1, 1); renderCal(); }));
      head.appendChild(el("h3", "cal-title", MONTHS[m] + " " + y));
      head.appendChild(nav("Next month", "\u203A", function () { calMonth = new Date(y, m + 1, 1); renderCal(); }));
      var tb = el("button", "chip cal-today", "Today");
      tb.type = "button";
      tb.addEventListener("click", function () { var d = new Date(); calMonth = new Date(d.getFullYear(), d.getMonth(), 1); calSel = localToday(); renderCal(); });
      head.appendChild(tb);
      host.appendChild(head);

      var items = {};
      function slot(d) { return items[d] || (items[d] = { tasks: [], events: [] }); }
      pool().forEach(function (t) { var d = dueOf(t); if (d) slot(d).tasks.push(t); });
      Object.keys(eventInfo).forEach(function (nm) { var d = eventInfo[nm].date; if (d) slot(d).events.push(nm); });

      var grid = el("div", "cal-grid");
      ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].forEach(function (d) { grid.appendChild(el("div", "cal-dow", d)); });
      var offset = (new Date(y, m, 1).getDay() + 6) % 7;
      var weeks = Math.ceil((offset + new Date(y, m + 1, 0).getDate()) / 7);
      for (var i = 0; i < weeks * 7; i++) {
        var d = new Date(y, m, 1 - offset + i), key = toYMD(d);
        var info = items[key] || { tasks: [], events: [] };
        var open = info.tasks.filter(function (t) { return t.status !== "done"; });
        var cell = el("button", "cal-day" + (d.getMonth() !== m ? " out" : "") + (key === today ? " today" : "") + (key === calSel ? " sel" : ""));
        cell.type = "button";
        cell.setAttribute("data-day", key);
        cell.setAttribute("aria-label", longDay(key) + ": " + info.events.length + " events, " + open.length + " open tasks");
        cell.setAttribute("aria-pressed", String(key === calSel));
        cell.appendChild(el("span", "cal-num", String(d.getDate())));
        var list = el("span", "cal-items");
        var chips = [];
        info.events.forEach(function (nm) { chips.push(el("span", "cal-ev", nm)); });
        open.forEach(function (t) {
          var p = PRANK.hasOwnProperty(t.priority) ? t.priority : "medium";
          chips.push(el("span", "cal-task prio-" + p, t.title));
        });
        chips.slice(0, 3).forEach(function (c) { list.appendChild(c); });
        if (chips.length > 3) list.appendChild(el("span", "cal-more", "+" + (chips.length - 3)));
        cell.appendChild(list);
        cell.addEventListener("click", function () {
          calSel = this.getAttribute("data-day");
          renderCal();
          var again = $("tv-cal").querySelector(".cal-day.sel");
          if (again) again.focus({ preventScroll: true });
        });
        grid.appendChild(cell);
      }
      host.appendChild(grid);
      var legend = el("p", "meta cal-legend");
      legend.appendChild(el("span", "cal-ev lg", "Event"));
      legend.appendChild(document.createTextNode(" "));
      legend.appendChild(el("span", "cal-task prio-medium lg", "Task due"));
      host.appendChild(legend);

      // Selected day
      var sel = items[calSel] || { tasks: [], events: [] };
      var detail = el("section", "cal-detail");
      var dh = el("div", "ec-head");
      var dl = el("div");
      dl.appendChild(el("h3", null, longDay(calSel)));
      dh.appendChild(dl);
      dh.appendChild(el("span", "cd " + countdownClass(calSel), countdownText(calSel)));
      detail.appendChild(dh);
      sel.events.forEach(function (nm) {
        var i = eventInfo[nm] || {};
        var row = el("div", "cal-evrow");
        row.appendChild(el("strong", null, nm));
        var bits = [];
        if (i.time) bits.push(i.time);
        if (i.location) bits.push(i.location);
        if (bits.length) row.appendChild(el("span", "meta", bits.join(" · ")));
        detail.appendChild(row);
      });
      if (sel.tasks.length) detail.appendChild(taskList(sel.tasks, today));
      if (!sel.tasks.length && !sel.events.length) detail.appendChild(el("p", "empty", "Nothing scheduled this day."));
      host.appendChild(detail);

      var loose = pool().filter(function (t) { return t.status !== "done" && !dueOf(t); });
      if (loose.length) {
        var det = el("details", "ec-done cal-loose");
        det.appendChild(el("summary", null, loose.length + (loose.length === 1 ? " task" : " tasks") + " without a due date"));
        det.appendChild(taskList(loose, today));
        host.appendChild(det);
      }
    }

    function initTodoForm() {
      var titleIn = $("todo-title-input"), assignee = $("todo-assignee"), due = $("todo-due"),
          prio = $("todo-priority"), evIn = $("todo-event"), grp = $("todo-group"),
          add = $("todo-add"), tmsg = $("todo-msg");
      fillAssignee(assignee, "");
      fillPriority(prio, "medium");

      // "Due" can be a fixed date, or a number of days before the event (follows the event's date in the Sheet).
      var relSel = $("todo-rel");
      [["", "Due on a date"], ["0", "Due on event day"], ["1", "Due 1 day before"], ["2", "Due 2 days before"],
       ["3", "Due 3 days before"], ["7", "Due 1 week before"], ["14", "Due 2 weeks before"]].forEach(function (x) {
        var o = el("option", null, x[1]);
        o.value = x[0];
        relSel.appendChild(o);
      });
      relSel.addEventListener("change", function () {
        due.hidden = relSel.value !== "";
        if (relSel.value !== "") due.value = "";
      });

      $("todo-more").addEventListener("click", function () { setFormOpen(!$("todo-form").classList.contains("open")); });
      $("todo-new").addEventListener("click", function () { showAddForm(true); });
      $("todo-cancel").addEventListener("click", function () { showAddForm(false); });
      $("todo-form").addEventListener("keydown", function (e) { if (e.key === "Escape") showAddForm(false); });
      document.querySelectorAll(".vtab").forEach(function (b) {
        b.addEventListener("click", function () {
          tview = b.getAttribute("data-tv");
          try { localStorage.setItem("mcc_tview", tview); } catch (e) { /* ignore */ }
          renderTodos();
        });
      });
      $("only-mine").addEventListener("change", function () { onlyMine = this.checked; renderTodos(); });
      var sIn = $("todo-search"), sT = null;
      sIn.addEventListener("input", function () {
        clearTimeout(sT);
        sT = setTimeout(function () { query = sIn.value.trim(); renderTodos(); }, 120);
      });

      grp.checked = groupByEvent;
      grp.addEventListener("change", function () { groupByEvent = grp.checked; renderTodos(); });

      document.querySelectorAll("#todo-panel .chip[data-filter]").forEach(function (c) {
        c.addEventListener("click", function () {
          todoFilter = c.getAttribute("data-filter");
          renderTodos();
        });
      });

      $("todo-form").addEventListener("submit", function (e) {
        e.preventDefault();
        var title = titleIn.value.trim();
        if (!title) { setMsg(tmsg, "Describe the task first.", "error"); return; }
        var row = { title: title, assignee_id: assignee.value || null, due_date: due.value || null };
        if (hasExtras) {
          row.priority = prio.value;
          row.event_name = evIn.value.trim().slice(0, 80) || null;
        }
        if (hasOffset && relSel.value !== "") {
          var ev = row.event_name && eventInfo[row.event_name];
          if (!ev || !ev.date) { setMsg(tmsg, "Pick an event that has a date on the events Sheet to set a due date relative to it.", "error"); return; }
          row.due_offset = +relSel.value;
          row.due_date = shiftYMD(ev.date, -row.due_offset);
        }
        add.disabled = true;
        setMsg(tmsg, "Adding…", "info");
        sb.from("todos").insert(row).then(function (r) {
          add.disabled = false;
          if (r.error) { setMsg(tmsg, "Couldn't add that task. Try again.", "error"); return; }
          due.value = ""; assignee.value = ""; prio.value = "medium";
          relSel.value = ""; due.hidden = false; evIn.value = "";
          showAddForm(false);
          setMsg(tmsg, "Task added.", "info");
          setTimeout(function () { if (tmsg.textContent === "Task added.") setMsg(tmsg, "", ""); }, 2500);
          todoFilter = "open";
          loadTodos();
        }).catch(function () {
          add.disabled = false;
          setMsg(tmsg, "Couldn't reach the server.", "error");
        });
      });
    }

    // ----- Newsletters (metadata only -- the text lives in a Google Doc) -----
    function newsletterItem(n) {
      var li = el("li", "nl-row");

      var main = el("div", "nl-main");
      main.appendChild(el("span", "nl-name", n.name));
      main.appendChild(el("span", "nl-meta", "Edited " + when(n.updated_at)));
      li.appendChild(main);

      var statusSel = el("select", "nl-status nl-status-" + n.status);
      [["draft", "Draft"], ["in_review", "In review"], ["published", "Published"]].forEach(function (pair) {
        var o = el("option", null, pair[1]);
        o.value = pair[0];
        if (pair[0] === n.status) o.selected = true;
        statusSel.appendChild(o);
      });
      statusSel.setAttribute("aria-label", "Status for " + n.name);
      statusSel.addEventListener("change", function () {
        var val = statusSel.value, prev = n.status;
        statusSel.disabled = true;
        sb.from("newsletters").update({ status: val }).eq("id", n.id).then(function (r) {
          statusSel.disabled = false;
          if (r.error) {
            setMsg($("nl-msg"), "Couldn't update status. Try again.", "error");
            statusSel.value = prev;
            return;
          }
          n.status = val;
          statusSel.className = "nl-status nl-status-" + val;
        });
      });
      li.appendChild(statusSel);

      var acts = el("div", "nl-acts");
      var preview = el("button", "link-btn", "Preview");
      preview.type = "button";
      preview.addEventListener("click", function () { openNewsletterPreview(n); });
      acts.appendChild(preview);

      var openLink = el("a", "link-btn", "Open doc");
      openLink.href = n.edit_link;
      openLink.target = "_blank";
      openLink.rel = "noopener";
      acts.appendChild(openLink);

      var del = el("button", "link-btn danger", "Delete");
      del.type = "button";
      del.addEventListener("click", function () {
        del.disabled = true;
        sb.from("newsletters").delete().eq("id", n.id).then(function (r) {
          if (r.error) { del.disabled = false; setMsg($("nl-msg"), "Couldn't delete that. Try again.", "error"); }
          else loadNewsletters();
        });
      });
      acts.appendChild(del);
      li.appendChild(acts);

      return li;
    }

    // Designed issues: the finished email, hosted as a page on the site. Listed from
    // newsletter/issues.json; "public": false means only execs see it here for now.
    function designedItem(d) {
      var li = el("li", "nl-row");
      var main = el("div", "nl-main");
      main.appendChild(el("span", "nl-name", d.name));
      main.appendChild(el("span", "nl-meta", "Designed email" + (d.date ? " \u00b7 " + dueLabel(d.date) : "")));
      li.appendChild(main);
      li.appendChild(el("span", "nl-status " + (d.public ? "nl-status-published" : "nl-status-in_review"), d.public ? "On the site" : "Execs only"));
      var acts = el("div", "nl-acts");
      var preview = el("button", "link-btn", "Preview");
      preview.type = "button";
      preview.addEventListener("click", function () { openDesignedPreview(d); });
      acts.appendChild(preview);
      var open = el("a", "link-btn", "Open page");
      open.href = d.path;
      open.target = "_blank";
      open.rel = "noopener";
      acts.appendChild(open);
      li.appendChild(acts);
      return li;
    }

    function renderNewsletters() {
      var list = $("nl-list");
      list.innerHTML = "";
      designedIssues.forEach(function (d) { list.appendChild(designedItem(d)); });
      if (!newsletters.length && !designedIssues.length) {
        list.appendChild(el("li", "empty", "No newsletters yet."));
        return;
      }
      newsletters.forEach(function (n) { list.appendChild(newsletterItem(n)); });
    }

    // ----- Registrations (from the website's Register buttons) -----
    var regs = [], regEvent = "", regInit = false;
    function regName(r) { return r.members ? r.members.full_name : (r.guest_name || ""); }
    function regEmail(r) { return r.members ? r.members.email : (r.guest_email || ""); }
    function regShort(r) { return String(r.ticket_code || "").replace(/-/g, "").slice(0, 8).toUpperCase(); }
    function regDate(iso) {
      var d = new Date(iso);
      return isNaN(d) ? "" : d.toLocaleString("en-CA", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    }

    function loadRegistrations() {
      return sb.from("event_registrations")
        .select("id, event_id, event_name, event_date, user_id, guest_name, guest_email, ticket_code, created_at, checked_in_at, members(full_name, email, student_number, year, program)")
        .order("created_at", { ascending: true })
        .then(function (r) {
          regOk = !r.error;
          $("reg-panel").hidden = !regOk;
          $("reg-missing").hidden = regOk;
          if (r.error) return;
          regs = r.data || [];
          renderRegEvents();
          renderRegs();
          renderHomeEvent();
          stamp("registrations");
        });
    }

    function renderRegEvents() {
      var sel = $("reg-event"), byId = {};
      regs.forEach(function (r) {
        var e = byId[r.event_id] || (byId[r.event_id] = { id: r.event_id, name: r.event_name || r.event_id, date: r.event_date || "", n: 0 });
        e.n++;
      });
      var list = Object.keys(byId).map(function (k) { return byId[k]; })
        .sort(function (a, b) { return (b.date || "").localeCompare(a.date || ""); });
      if (!regEvent || !byId[regEvent]) regEvent = byId[homeEventId()] ? homeEventId() : (list.length ? list[0].id : "");
      sel.textContent = "";
      if (!list.length) { var o0 = el("option", null, "No registrations yet"); o0.value = ""; sel.appendChild(o0); }
      list.forEach(function (e) {
        var o = el("option", null, e.name + (e.date ? " · " + e.date : "") + " (" + e.n + ")");
        o.value = e.id;
        if (e.id === regEvent) o.selected = true;
        sel.appendChild(o);
      });
    }

    function regFiltered() {
      var q = ($("reg-search").value || "").trim().toLowerCase().replace(/-/g, "");
      return regs.filter(function (r) {
        if (r.event_id !== regEvent) return false;
        if (!q) return true;
        return (regName(r) + " " + regEmail(r) + " " + regShort(r) + " " + String(r.ticket_code || "").replace(/-/g, "")).toLowerCase().indexOf(q) > -1;
      });
    }

    function renderRegs() {
      var rows = regFiltered(), body = $("reg-rows");
      var all = regs.filter(function (r) { return r.event_id === regEvent; });
      var members = all.filter(function (r) { return r.user_id; }).length;
      var inCount = all.filter(function (r) { return r.checked_in_at; }).length;
      var stats = $("reg-stats");
      stats.textContent = "";
      [[all.length, "Registered"], [members, "Members"], [all.length - members, "Guests"], [inCount, "Checked in"]].forEach(function (s) {
        var b = el("div", "reg-stat"); b.appendChild(el("b", null, String(s[0]))); b.appendChild(el("span", null, s[1])); stats.appendChild(b);
      });
      body.textContent = "";
      $("reg-empty").hidden = all.length > 0;
      rows.forEach(function (r) {
        var tr = el("tr", r.checked_in_at ? "in" : "");
        var m = r.members || {};
        tr.appendChild(el("td", null, regName(r)));
        var t = el("td"); t.appendChild(el("span", "reg-tag" + (r.user_id ? " member" : ""), r.user_id ? "Member" : "Guest")); tr.appendChild(t);
        tr.appendChild(el("td", null, regEmail(r)));
        tr.appendChild(el("td", null, m.student_number || ""));
        tr.appendChild(el("td", null, [m.year, m.program].filter(Boolean).join(" · ")));
        tr.appendChild(el("td", "reg-code", regShort(r)));
        tr.appendChild(el("td", null, regDate(r.created_at)));
        var c = el("td", "c"), box = el("input", "reg-check");
        box.type = "checkbox"; box.checked = !!r.checked_in_at;
        box.setAttribute("aria-label", "Checked in: " + regName(r));
        box.addEventListener("change", function () {
          var val = box.checked ? new Date().toISOString() : null;
          box.disabled = true;
          sb.from("event_registrations").update({ checked_in_at: val }).eq("id", r.id).then(function (res) {
            box.disabled = false;
            if (res.error) { box.checked = !box.checked; setMsg($("reg-msg"), "Couldn't save that check-in. Try again.", "error"); return; }
            r.checked_in_at = val;
            renderRegs();
            renderHomeEvent();
          });
        });
        c.appendChild(box); tr.appendChild(c);
        ["Name", "Type", "Email", "Student #", "Year \u00b7 Program", "Ticket", "Registered", "Checked in"].forEach(function (lab, i) {
          if (tr.children[i]) tr.children[i].setAttribute("data-label", lab);
        });
        body.appendChild(tr);
      });
    }

    function regCsv() {
      var cell = function (v) { v = v == null ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
      var head = ["name", "type", "email", "student_number", "year", "program", "ticket", "registered_at", "checked_in_at"];
      var lines = [head.join(",")].concat(regs.filter(function (r) { return r.event_id === regEvent; }).map(function (r) {
        var m = r.members || {};
        return [regName(r), r.user_id ? "member" : "guest", regEmail(r), m.student_number, m.year, m.program, regShort(r), r.created_at, r.checked_in_at].map(cell).join(",");
      }));
      var blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "registrations-" + (regEvent || "event") + ".csv";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    }

    function initRegistrations() {
      if (regInit) return;
      regInit = true;
      $("reg-event").addEventListener("change", function () { regEvent = this.value; renderRegs(); });
      $("reg-search").addEventListener("input", renderRegs);
      $("reg-csv").addEventListener("click", regCsv);
    }

    // ----- Club members (from the Join the Club form, join.html) -----
    var mems = [], regOk = true, memOk = true, memInit = false;
    var MEM_KIND = { undergrad: "Undergrad", grad: "Grad student", faculty: "Faculty / staff", alumni: "Alumni", external: "Not at UofT" };
    function memName(m) { return m.full_name + (m.preferred_name ? " (" + m.preferred_name + ")" : ""); }

    function initMembers() {
      if (memInit) return;
      memInit = true;
      $("mem-search").addEventListener("input", renderMembers);
      $("mem-csv").addEventListener("click", memCsv);
    }

    function loadMembers() {
      return sb.from("club_members")
        .select("id, full_name, preferred_name, email, affiliation, utorid, student_number, year_of_study, ideas, newsletter, account_id, created_at")
        .order("created_at", { ascending: false })
        .then(function (r) {
          memOk = !r.error;
          mems = r.data || [];
          $("mem-panel").hidden = !memOk;
          $("mem-missing").hidden = memOk;
          if (memOk) renderMembers();
          stamp("members");
        });
    }

    function memFiltered() {
      var q = ($("mem-search").value || "").trim().toLowerCase();
      if (!q) return mems;
      return mems.filter(function (m) {
        return (memName(m) + " " + m.email + " " + (m.utorid || "") + " " + (m.student_number || "")).toLowerCase().indexOf(q) > -1;
      });
    }

    function renderMembers() {
      var body = $("mem-rows"), stats = $("mem-stats");
      var students = mems.filter(function (m) { return m.affiliation === "undergrad" || m.affiliation === "grad"; }).length;
      var news = mems.filter(function (m) { return m.newsletter; }).length;
      stats.textContent = "";
      [[mems.length, "Members"], [students, "Students"], [mems.length - students, "Others"], [news, "Newsletter"]].forEach(function (s) {
        var b = el("div", "reg-stat"); b.appendChild(el("b", null, String(s[0]))); b.appendChild(el("span", null, s[1])); stats.appendChild(b);
      });
      body.textContent = "";
      $("mem-empty").hidden = mems.length > 0;
      memFiltered().forEach(function (m) {
        var tr = el("tr");
        var name = el("td", null, memName(m));
        if (m.ideas) name.appendChild(el("span", "mem-idea", m.ideas));
        tr.appendChild(name);
        var k = el("td"); k.appendChild(el("span", "reg-tag" + (m.account_id ? " member" : ""), MEM_KIND[m.affiliation] || m.affiliation)); tr.appendChild(k);
        tr.appendChild(el("td", null, m.email));
        tr.appendChild(el("td", null, m.utorid || ""));
        tr.appendChild(el("td", null, m.student_number || ""));
        tr.appendChild(el("td", null, m.year_of_study || ""));
        tr.appendChild(el("td", null, regDate(m.created_at)));
        var c = el("td", "c"), del = el("button", "link-btn danger", "Remove");
        del.type = "button";
        del.setAttribute("aria-label", "Remove " + memName(m));
        // First press asks, second press (within a few seconds) removes for good.
        var armed = null;
        del.addEventListener("click", function () {
          if (!armed) {
            del.textContent = "Sure?";
            armed = setTimeout(function () { armed = null; del.textContent = "Remove"; }, 4000);
            return;
          }
          clearTimeout(armed);
          del.disabled = true;
          sb.from("club_members").delete().eq("id", m.id).then(function (res) {
            if (res.error) {
              armed = null; del.disabled = false; del.textContent = "Remove";
              setMsg($("mem-msg"), "Couldn't remove that member. Try again.", "error");
              return;
            }
            mems = mems.filter(function (x) { return x.id !== m.id; });
            renderMembers();
          });
        });
        c.appendChild(del); tr.appendChild(c);
        ["Name", "Connection", "Email", "UTORid", "Student #", "Year", "Joined", "Remove"].forEach(function (lab, i) {
          tr.children[i].setAttribute("data-label", lab);
        });
        body.appendChild(tr);
      });
    }

    function memCsv() {
      var cell = function (v) {
        v = v == null ? "" : String(v);
        if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;        // so a spreadsheet never runs a member's text as a formula
        return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
      };
      var head = ["name", "preferred_name", "email", "connection", "utorid", "student_number", "year_of_study", "newsletter", "ideas", "joined_at"];
      var lines = [head.join(",")].concat(mems.map(function (m) {
        return [m.full_name, m.preferred_name, m.email, m.affiliation, m.utorid, m.student_number, m.year_of_study,
                m.newsletter ? "yes" : "no", m.ideas, m.created_at].map(cell).join(",");
      }));
      var blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "club-members.csv";
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    }

    // ----- Questions (sent from the Ask MCC chat when it couldn't answer) -----
    // Replies go out from the exec's own mail app (mailto:), so no email service is needed.
    // "Teach Ask MCC" puts the Q&A in the public view ask_answers_public, which the bot reads.
    var qs = [], qShow = "open", qInit = false;

    function loadQuestions() {
      return sb.from("ask_questions")
        .select("id, question, email, context, status, answer, teach, answered_at, created_at")
        .order("created_at", { ascending: false })
        .limit(300)
        .then(function (r) {
          if (r.error) { $("q-panel").hidden = true; $("q-missing").hidden = false; return; }
          $("q-panel").hidden = false; $("q-missing").hidden = true;
          qs = r.data || [];
          renderQuestions();
          stamp("questions");
        });
    }

    function replyLink(q, answer) {
      var who = (me && me.name) ? me.name : "The MCC team";
      var body = "Hi,\n\nThanks for asking Ask MCC:\n\n> " + q.question + "\n\n" + answer +
        "\n\n" + who + "\nMyanmar Culture Club, University of Toronto\nhttps://uoftmcc.ca";
      return "mailto:" + encodeURIComponent(q.email) + "?subject=" + encodeURIComponent("Your question to MCC") +
        "&body=" + encodeURIComponent(body);
    }

    function saveQuestion(q, patch, btn) {
      if (btn) btn.disabled = true;
      return sb.from("ask_questions").update(patch).eq("id", q.id).then(function (r) {
        if (btn) btn.disabled = false;
        if (r.error) { setMsg($("q-msg"), "Couldn't save that. Try again.", "error"); return false; }
        Object.keys(patch).forEach(function (k) { q[k] = patch[k]; });
        renderQuestions();
        return true;
      });
    }

    function renderQuestions() {
      var counts = { open: 0, answered: 0, dismissed: 0 };
      qs.forEach(function (q) { counts[q.status] = (counts[q.status] || 0) + 1; });
      Object.keys(counts).forEach(function (k) { var b = $("q-n-" + k); if (b) b.textContent = counts[k]; });
      renderHomeQuestions();
      document.querySelectorAll(".q-filter").forEach(function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-q") === qShow)); });
      var list = $("q-list"), rows = qs.filter(function (q) { return q.status === qShow; });
      list.textContent = "";
      $("q-empty").hidden = rows.length > 0;
      rows.forEach(function (q) {
        var li = el("li", "q-item");
        li.appendChild(el("p", "q-text", q.question));
        li.appendChild(el("p", "meta", regDate(q.created_at) + " \u00b7 " +
          (q.email ? "reply to " + q.email : "no email left (your answer only teaches Ask MCC)")));
        if (q.context) {
          var d = el("details", "q-ctx");
          d.appendChild(el("summary", null, "What Ask MCC said"));
          d.appendChild(el("p", null, q.context));
          li.appendChild(d);
        }
        if (q.status === "answered") {
          li.appendChild(el("p", "q-answer", q.answer || ""));
          var tags = el("p", "meta", (q.teach ? "Ask MCC knows this answer" : "Not taught to Ask MCC") +
            (q.answered_at ? " \u00b7 answered " + regDate(q.answered_at) : ""));
          li.appendChild(tags);
          var row0 = el("div", "q-row");
          var tg = el("button", "btn ghost", q.teach ? "Stop teaching it" : "Teach Ask MCC");
          tg.type = "button";
          tg.addEventListener("click", function () { saveQuestion(q, { teach: !q.teach }, tg); });
          row0.appendChild(tg);
          if (q.email) {
            var again = el("a", "btn ghost", "Email again");
            again.href = replyLink(q, q.answer || "");
            row0.appendChild(again);
          }
          li.appendChild(row0);
        } else {
          var ta = el("textarea", "q-input");
          ta.rows = 3; ta.maxLength = 2000; ta.placeholder = "Your answer\u2026";
          ta.setAttribute("aria-label", "Your answer to: " + q.question);
          ta.value = q.answer || "";
          li.appendChild(ta);
          var row = el("div", "q-row");
          var send = el("button", "btn", q.email ? "Reply by email" : "Save answer");
          send.type = "button";
          var lab = el("label", "q-teach"), box = el("input");
          box.type = "checkbox"; box.checked = true;
          lab.appendChild(box); lab.appendChild(document.createTextNode(" Teach Ask MCC this answer"));
          send.addEventListener("click", function () {
            var answer = ta.value.trim();
            if (!answer) { setMsg($("q-msg"), "Write an answer first.", "error"); ta.focus(); return; }
            // Open the mail app first, inside the click (browsers block it later), then save.
            if (q.email) window.location.href = replyLink(q, answer);
            saveQuestion(q, { answer: answer, teach: box.checked, status: "answered",
                              answered_by: me && me.id, answered_at: new Date().toISOString() }, send)
              .then(function (ok) { if (ok) setMsg($("q-msg"), box.checked ? "Answered. Ask MCC will know this within 6 hours." : "Answered."); });
          });
          row.appendChild(send); row.appendChild(lab);
          var dis = el("button", "q-dismiss", q.status === "dismissed" ? "Move back to waiting" : "Dismiss");
          dis.type = "button";
          dis.addEventListener("click", function () { saveQuestion(q, { status: q.status === "dismissed" ? "open" : "dismissed" }, dis); });
          row.appendChild(dis);
          li.appendChild(row);
        }
        list.appendChild(li);
      });
    }

    function initQuestions() {
      if (qInit) return;
      qInit = true;
      document.querySelectorAll(".q-filter").forEach(function (b) {
        b.addEventListener("click", function () { qShow = b.getAttribute("data-q"); renderQuestions(); });
      });
    }

    function loadDesignedIssues() {
      return fetch("newsletter/issues.json", { cache: "no-cache" })
        .then(function (r) { return r.ok ? r.json() : []; })
        .then(function (list) {
          designedIssues = (Array.isArray(list) ? list : []).filter(function (d) {
            return d && typeof d.name === "string" && typeof d.path === "string" && /^newsletter\/[\w-]+\/$/.test(d.path);
          });
        })
        .catch(function () { designedIssues = []; });
    }

    function loadNewsletters() {
      loadDesignedIssues().then(function () { if (!$("nl-panel").hidden) renderNewsletters(); });
      return sb.from("newsletters")
        .select("id, name, status, edit_link, publish_link, updated_at")
        .order("updated_at", { ascending: false })
        .then(function (r) {
          if (r.error) {
            newsletters = [];
            $("nl-missing").hidden = false;
            loadDesignedIssues().then(function () {
              $("nl-panel").hidden = !designedIssues.length;
              if (designedIssues.length) renderNewsletters();
            });
            return;
          }
          newsletters = r.data || [];
          $("nl-panel").hidden = false;
          $("nl-missing").hidden = true;
          renderNewsletters();
          stamp("newsletters");
        });
    }

    function initNewsletterForm() {
      var btnNew = $("nl-new"), form = $("nl-form"), cancel = $("nl-cancel");
      var nameIn = $("nl-name-input"), editIn = $("nl-edit-input"), pubIn = $("nl-publish-input"), statusIn = $("nl-status-input");
      var msg = $("nl-msg"), add = $("nl-add");

      function showForm(show) {
        form.hidden = !show;
        btnNew.setAttribute("aria-expanded", String(show));
        btnNew.hidden = show;
        if (show) {
          form.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "nearest" });
          nameIn.focus({ preventScroll: true });
        }
      }
      btnNew.addEventListener("click", function () { showForm(true); });
      cancel.addEventListener("click", function () { showForm(false); });
      form.addEventListener("keydown", function (e) { if (e.key === "Escape") showForm(false); });

      form.addEventListener("submit", function (e) {
        e.preventDefault();
        var name = nameIn.value.trim();
        var editLink = editIn.value.trim();
        var pubLink = pubIn.value.trim();
        if (!name) { setMsg(msg, "Give it a name first.", "error"); return; }
        if (!/^https:\/\//.test(editLink)) { setMsg(msg, "Paste the Google Doc's edit link (starts with https://).", "error"); return; }
        if (pubLink && !/^https:\/\//.test(pubLink)) { setMsg(msg, "The publish-to-web link should start with https://.", "error"); return; }
        var row = { name: name, edit_link: editLink, publish_link: pubLink || null, status: statusIn.value };
        add.disabled = true;
        setMsg(msg, "Adding\u2026", "info");
        sb.from("newsletters").insert(row).then(function (r) {
          add.disabled = false;
          if (r.error) { setMsg(msg, "Couldn't add that. Try again.", "error"); return; }
          nameIn.value = ""; editIn.value = ""; pubIn.value = ""; statusIn.value = "draft";
          showForm(false);
          setMsg(msg, "Newsletter added.", "info");
          setTimeout(function () { if (msg.textContent === "Newsletter added.") setMsg(msg, "", ""); }, 2500);
          loadNewsletters();
        }).catch(function () {
          add.disabled = false;
          setMsg(msg, "Couldn't reach the server.", "error");
        });
      });
    }

    // ----- Newsletter preview (reuses the same Google-Doc sanitizing the public
    // newsletter.html page does, so execs see what visitors will actually see) -----
    function sanitizeDocContent(root) {
      root.querySelectorAll("p.subtitle").forEach(function (p) {
        p.setAttribute("data-nl", "subtitle");
      });
      root.querySelectorAll("p.title").forEach(function (p) {
        var h = root.ownerDocument.createElement("h1");
        h.innerHTML = p.innerHTML;
        p.replaceWith(h);
      });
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
      root.querySelectorAll("*").forEach(function (node) {
        node.removeAttribute("style");
        if (node.tagName !== "A" && node.tagName !== "IMG") node.removeAttribute("class");
        node.removeAttribute("id");
      });
      root.removeAttribute("id");
      return root;
    }

    function closeNewsletterPreview() {
      $("nl-preview-overlay").hidden = true;
      var fr = $("nl-preview-frame");
      if (fr) fr.remove();
      $("nl-preview-overlay").classList.remove("is-page");
    }

    function openDesignedPreview(d) {
      var overlay = $("nl-preview-overlay"), stateEl = $("nl-preview-state"), body = $("nl-preview-content");
      $("nl-preview-title").textContent = d.name;
      $("nl-preview-meta").textContent = d.public ? "Designed email \u00b7 on the site" : "Designed email \u00b7 execs only";
      body.hidden = true;
      body.innerHTML = "";
      overlay.classList.add("is-page");
      var old = $("nl-preview-frame");
      if (old) old.remove();
      var fr = document.createElement("iframe");
      fr.id = "nl-preview-frame";
      fr.className = "nl-preview-frame";
      fr.title = d.name;
      fr.src = d.path;
      stateEl.textContent = "Loading\u2026";
      stateEl.hidden = false;
      fr.addEventListener("load", function () {
        stateEl.hidden = true;
        try {
          var h = fr.contentDocument.documentElement.scrollHeight;
          if (h) fr.style.height = h + "px";
        } catch (e) { /* cross-origin: keep the CSS height */ }
      });
      body.parentNode.appendChild(fr);
      overlay.hidden = false;
    }

    function openNewsletterPreview(n) {
      var overlay = $("nl-preview-overlay"), stateEl = $("nl-preview-state"), body = $("nl-preview-content");
      var oldFr = $("nl-preview-frame");
      if (oldFr) oldFr.remove();
      $("nl-preview-overlay").classList.remove("is-page");
      $("nl-preview-title").textContent = n.name;
      $("nl-preview-meta").textContent = "Edited " + when(n.updated_at);
      body.hidden = true;
      body.innerHTML = "";
      stateEl.hidden = false;
      overlay.hidden = false;

      if (!n.publish_link) {
        stateEl.textContent = "This issue doesn't have a publish-to-web link yet, so there's nothing to preview. In the Google Doc: File → Share → Publish to web → Publish, then add that link to this newsletter.";
        return;
      }
      stateEl.textContent = "Loading…";
      fetch(n.publish_link)
        .then(function (resp) {
          if (!resp.ok) throw new Error("fetch failed: " + resp.status);
          return resp.text();
        })
        .then(function (html) {
          var parsed = new DOMParser().parseFromString(html, "text/html");
          var root = parsed.querySelector("#contents .doc-content") || parsed.querySelector("#contents");
          if (!root) throw new Error("couldn't find the document's content");
          sanitizeDocContent(root);
          body.innerHTML = "";
          body.appendChild(document.importNode(root, true));
          stateEl.hidden = true;
          body.hidden = false;
        })
        .catch(function () {
          stateEl.textContent = "Couldn't load this newsletter right now. Make sure “Publish to web” is still on for that doc.";
        });
    }

    function initNewsletterPreview() {
      $("nl-preview-close").addEventListener("click", closeNewsletterPreview);
      $("nl-preview-overlay").addEventListener("click", function (e) {
        if (e.target === $("nl-preview-overlay")) closeNewsletterPreview();
      });
      document.addEventListener("keydown", function (e) {
        if (e.key === "Escape" && !$("nl-preview-overlay").hidden) closeNewsletterPreview();
      });
    }

    // ----- App shell: views, routing, lazy loading -----
    var VIEWS = ["home", "todo", "meet", "newsletters", "registrations", "members", "questions", "account"];
    var TITLES = { home: "Home", todo: "Tasks", meet: "Meetings", newsletters: "Newsletters", registrations: "Registrations", members: "Members", questions: "Questions", account: "Account" };
    var locked = false;       // true until a new exec has chosen their own password
    var appStarted = false, viewNow = null;
    var loadedAt = {};        // view key -> ms timestamp of last data load
    function stamp(k) { loadedAt[k] = Date.now(); }
    function fresh(k, secs) { return loadedAt[k] && Date.now() - loadedAt[k] < secs * 1000; }

    function viewFromHash() {
      var h = (location.hash || "").replace(/^#/, "").split("?")[0];
      return VIEWS.indexOf(h) > -1 ? h : "home";
    }
    function navigate(name) {
      if (location.hash === "#" + name) showView(name, true); else location.hash = "#" + name;
    }
    function setLocked(v) {
      locked = v;
      document.querySelectorAll(".tb-tab").forEach(function (a) {
        a.classList.toggle("locked", v);
        if (v) a.setAttribute("aria-disabled", "true"); else a.removeAttribute("aria-disabled");
      });
    }

    function startApp() {
      if (appStarted) return Promise.resolve();
      appStarted = true;
      initShoutForm();
      initNewsletterForm();
      initNewsletterPreview();
      initHome();
      // Team first: its names + ids feed the lounge reactions and the to-do board.
      return loadTeam().then(function () {
        initTodoForm();
        // Questions and registrations load up front as well: Home and the tab counts show them.
        return Promise.all([loadAnnouncement(), loadShouts(), loadSheetEvents().then(loadTodos), loadQuestions(), loadRegistrations()]);
      }).then(function () { enterView(viewNow); });
    }

    // Runs whenever a view is shown (and once data is ready). Data is refreshed if it's gone stale.
    function enterView(name) {
      if (!appStarted || !name) return;
      if (name === "home") {
        if (!fresh("home", 20)) { loadAnnouncement(); loadShouts(); }
        if (!fresh("questions", 60)) loadQuestions();
        if (!fresh("registrations", 60)) loadRegistrations();
      } else if (name === "todo") {
        if (!fresh("todo", 15)) loadTodos();
      } else if (name === "meet") {
        if (window.MCCMeet) window.MCCMeet.init(sb, me.id);     // starts once; retries if a load failed
      } else if (name === "newsletters") {
        if (!fresh("newsletters", 15)) loadNewsletters();
      } else if (name === "registrations") {
        initRegistrations();
        if (!fresh("registrations", 10)) loadRegistrations();
      } else if (name === "members") {
        initMembers();
        if (!fresh("members", 10)) loadMembers();
      } else if (name === "questions") {
        initQuestions();
        if (!fresh("questions", 10)) loadQuestions();
      }
    }

    function showView(name, focusHeading) {
      if (locked) name = "account";
      VIEWS.forEach(function (v) { $("view-" + v).hidden = v !== name; });
      document.querySelectorAll(".tb-tab").forEach(function (a) {
        if (a.getAttribute("data-view") === name) {
          a.setAttribute("aria-current", "page");
          if (a.scrollIntoView) a.scrollIntoView({ block: "nearest", inline: "center" });   // phones: the tab row scrolls
        } else a.removeAttribute("aria-current");
      });
      document.title = TITLES[name] + " \u2014 Myanmar Culture Club";
      var changed = viewNow !== name;
      viewNow = name;
      if (changed) {
        window.scrollTo({ top: 0, behavior: "instant" });
        if (focusHeading) {
          var h = $("view-" + name).querySelector("h1");
          if (h) h.focus({ preventScroll: true });
        }
      }
      enterView(name);
      if (name === "todo" && addOnArrival) { addOnArrival = false; showAddForm(true); }
    }

    // ----- Choose / change password -----
    var MIN_PASSWORD = 10;
    function pwError(err) {
      var code = (err && (err.code || err.error_code)) || "", text = (err && err.message) || "";
      if (code === "same_password" || /different from the old/i.test(text)) return "That's the same as your current password. Pick a new one.";
      if (code === "weak_password" || /weak|at least one character/i.test(text)) return "That password is too easy to guess. Try a few random words, or add numbers and capital letters.";
      if (code === "reauthentication_needed" || /reauthenticat/i.test(text)) return "For security, please sign out, sign back in, and try again.";
      if (/rate limit|too many/i.test(text)) return "Too many tries. Wait a minute and try again.";
      if (err && (err.status === 401 || err.status === 403)) return "Your session has expired. Sign in again, then try again.";
      return "Couldn't change your password. Please try again.";
    }
    function initPasswordForm(passwordSet, onFirstSet) {
      var panel = $("pw-panel"), form = $("pw-form"), pmsg = $("pw-msg"), btn = $("pw-btn");
      var pwNew = $("pw-new"), pwConfirm = $("pw-confirm");
      var forced = !passwordSet;

      function applyMode() {
        $("pw-title").textContent = forced ? (isRecovery ? "Choose a new password" : "Set your own password") : "Change your password";
        $("pw-sub").textContent = forced
          ? (isRecovery
              ? "Pick a new password to finish resetting. Only you will know it."
              : "You're signed in with a temporary password. Choose your own now. Only you will know it, and you'll use it from here on.")
          : "Pick something you don't use anywhere else.";
        panel.classList.toggle("forced", forced);
      }
      applyMode();
      panel.hidden = false;

      $("pw-show").addEventListener("change", function () {
        var t = this.checked ? "text" : "password";
        pwNew.type = t; pwConfirm.type = t;
      });

      form.addEventListener("submit", function (e) {
        e.preventDefault();
        var a = pwNew.value, b = pwConfirm.value;
        if (a.length < MIN_PASSWORD) { setMsg(pmsg, "Use at least " + MIN_PASSWORD + " characters.", "error"); return; }
        if (a !== b) { setMsg(pmsg, "The two passwords don't match.", "error"); return; }
        btn.disabled = true;
        setMsg(pmsg, "Saving…", "info");
        sb.auth.updateUser({ password: a, data: { password_set: true } }).then(function (r) {
          btn.disabled = false;
          if (r.error) {
            setMsg(pmsg, pwError(r.error), "error");
            return;
          }
          pwNew.value = ""; pwConfirm.value = "";
          if (forced) {
            forced = false;
            if (isRecovery && window.history && history.replaceState) history.replaceState(null, "", location.pathname);
            applyMode();
            setMsg(pmsg, "Password saved. It's only known to you now.", "info");
            onFirstSet();
          } else {
            setMsg(pmsg, "Password changed.", "info");
          }
        }).catch(function () {
          btn.disabled = false;
          setMsg(pmsg, "Couldn't reach the server.", "error");
        });
      });
    }

    // ----- Account menu (top right) -----
    function initAccountMenu() {
      var btn = $("acct-btn"), menu = $("acct-menu");
      function set(open) { menu.hidden = !open; btn.setAttribute("aria-expanded", String(open)); }
      btn.addEventListener("click", function () { set(menu.hidden); });
      menu.addEventListener("click", function (e) { if (e.target.closest("a, button")) set(false); });
      document.addEventListener("click", function (e) { if (!menu.hidden && !e.target.closest(".acct")) set(false); });
      document.addEventListener("keydown", function (e) {
        if (e.key === "Escape" && !menu.hidden) { set(false); btn.focus(); }
      });
    }

    // ----- boot -----
    function bootFail(text) {
      var bt = $("boot-text");
      bt.textContent = text + " ";
      var a = el("a", null, "Back to sign in");
      a.href = "login.html";
      bt.appendChild(a);
      $("boot").classList.add("failed");
    }

    window.addEventListener("hashchange", function () { if (appStarted || viewNow) showView(viewFromHash(), true); });

    document.querySelector(".tb-nav").addEventListener("click", function (e) {
      var a = e.target.closest(".tb-tab");
      if (a && locked) e.preventDefault();
    });

    document.querySelectorAll('[data-action="signout"]').forEach(function (b) {
      b.addEventListener("click", function () {
        b.disabled = true;
        clearSid(); sb.auth.signOut().then(goLogin, goLogin);
      });
    });

    sb.auth.getSession().then(function (r) {
      var session = r.data && r.data.session;
      if (!session) return goLogin();

      // Ask the server (not just the local token) who this is.
      return sb.auth.getUser().then(function (u) {
        if (u.error || !u.data || !u.data.user) { return sb.auth.signOut().then(goLogin); }
        var user = u.data.user;

        return sb.from("profiles").select("display_name, role, is_exec").eq("id", user.id).maybeSingle()
          .then(function (p) {
            var prof = p.data;
            // Members have accounts too now; only execs get past this point.
            // (The database enforces this as well; this just shows a friendly message.)
            if (!prof || prof.is_exec !== true) {
              var boot = $("boot");
              boot.classList.add("failed");
              $("boot-text").innerHTML = "This area is for MCC execs only.<br><a href=\"index.html\">Back to the website</a>";
              return;
            }
            var name = (prof && prof.display_name) || (user.email || "").split("@")[0] || "friend";
            var role = (prof && prof.role) || "exec";
            me = { id: user.id, name: name, role: role, email: user.email || "" };
            startHeartbeat();

            $("side-name").textContent = name;
            $("side-role").textContent = role;
            $("acct-av").textContent = initials(name);
            initAccountMenu();
            $("account-sub").textContent = name + " · " + role + " · " + me.email;
            $("boot").hidden = true;
            $("app-shell").hidden = false;

            // First sign-in: the exec must replace the temporary password you gave them
            // before they see anything else. (This is a courtesy gate, not a security
            // boundary: it keeps passwords known only to their owners.)
            var passwordSet = !isRecovery && !!(user.user_metadata && user.user_metadata.password_set);
            initPasswordForm(passwordSet, function () {
              setLocked(false);
              startApp();
              navigate("home");
            });
            if (!passwordSet) {
              setLocked(true);
              if (window.history && history.replaceState) history.replaceState(null, "", location.pathname + "#account");
              showView("account");
              return;
            }
            showView(viewFromHash());
            return startApp();
          });
      });
    }).catch(function () {
      bootFail("Couldn't load your profile.");
    });
  }
})();
