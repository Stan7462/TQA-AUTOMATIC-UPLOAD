const $ = (id) => document.getElementById(id);
const DELAY_OPTIONS = [5, 15, 30, 60, 90, 120];
let state = {};

async function send(command, data = {}) {
  const response = await chrome.runtime.sendMessage({ command, ...data });
  if (!response?.ok) throw new Error(response?.error || "Extension did not respond.");
  return response.result;
}

function render() {
  const queue = state.queue || [];
  const uploadableQueue = queue.filter((qc) => !qc.observationLinkRequired);
  const run = state.run || {};
  const runStatus = run.status || "ready";
  const authenticated = Boolean(state.hasAuth);
  const update=state.updateInfo||{status:'checking'};
  const current=update.status==='current';
  $("extension-version").textContent=`v${update.installedVersion||chrome.runtime.getManifest().version}`;
  $("extension-update").hidden=current||update.status==='checking';
  $("update-heading").textContent=update.status==='update_required'?'Update available · uploads locked':'Update check unavailable';
  $("update-message").textContent=update.status==='update_required'
    ? `Installed v${update.installedVersion}. Latest v${update.latestVersion}. ${run.status==='running'?'The current QC will finish; the next QC is blocked.':'Update and reload the extension before uploading QCs.'}`
    : update.message||'Checking for the latest extension version…';
  $("download-update").hidden=update.status!=='update_required';
  document.body.classList.toggle("signed-out", !authenticated);
  $("authenticated-content").hidden = !authenticated;
  $("auth-title").textContent = authenticated ? (state.tenantName || "TQA admin connected") : "Connect your TQA app";
  $("auth-status").textContent = authenticated
    ? `${state.tenantName || "TQA"} · Admin ${state.connectedTechId}`
    : "Use your Admin ID and password.";
  $("auth-card").classList.toggle("missing", !authenticated);
  $("auth-icon").textContent = authenticated ? "✓" : "→";
  $("login-form").hidden = authenticated;
  $("disconnect").hidden = !authenticated;
  if (authenticated) $("auth-error").hidden = true;
  $("run-state").textContent = runStatus === "running" ? "Uploading" : !current ? "Update required" : runStatus === "needs_review" ? "Needs review" : ["failed", "error"].includes(runStatus) ? "Attention" : "Ready";
  $("run-state").className = `state-pill ${runStatus}`;
  $("total").textContent = String(queue.length);
  $("status").textContent = run.stage === "waiting" && Number.isFinite(run.waitRemainingSeconds)
    ? `Next QC begins in ${run.waitRemainingSeconds} second${run.waitRemainingSeconds === 1 ? "" : "s"}.`
    : run.message || "Ready.";
  const progressTotal = Math.max(0, run.total || queue.length);
  const queueComplete = runStatus === "done";
  const progressIndex = queueComplete ? progressTotal : Math.min(run.index || 0, progressTotal);
  const progressPercent = progressTotal ? Math.round((progressIndex / progressTotal) * 100) : 0;
  $("counts").textContent = queueComplete
    ? (progressTotal ? `QC ${progressTotal} of ${progressTotal}` : "No QCs to process")
    : `QC ${run.index || 0} of ${progressTotal} · Photo ${run.photoIndex || 0} of ${run.photoTotal || 0}`;
  $("progress-label").textContent = queueComplete ? "Queue complete" : run.jobNumber ? `Job ${run.jobNumber}` : "Queue progress";
  $("progress-percent").textContent = `${progressPercent}%`;
  $("progress").max = Math.max(1, progressTotal);
  $("progress").value = progressIndex;
  $("progress").setAttribute("aria-valuetext", `${progressPercent}% · QC ${progressIndex} of ${progressTotal}`);
  $("start").disabled = !authenticated || !current || !uploadableQueue.length || run.status === "running" || run.status === "needs_review";
  $("resume-review").disabled=!current;
  $("confirm-reviewed").disabled=!current;
  $("stop").disabled = run.status !== "running";
  $("resume-review").hidden = run.status !== "needs_review";
  $("ack-review").hidden = run.status !== "needs_review";
  $("confirm-reviewed").hidden = run.status !== "needs_review" || !run.jobId;
  const delaySeconds = DELAY_OPTIONS.includes(state.qcDelaySeconds) ? state.qcDelaySeconds : 30;
  $("qc-delay").value = String(DELAY_OPTIONS.indexOf(delaySeconds));
  $("delay-value").textContent = `${delaySeconds} seconds`;
  const rideAlongPercentage = Number.isInteger(state.rideAlongPercentage) ? state.rideAlongPercentage : 50;
  $("ride-along-percentage").value = String(rideAlongPercentage);
  $("ride-along-percentage").disabled = run.status === "running";
  $("ride-along-value").textContent = `${rideAlongPercentage}%`;
  $("queue").replaceChildren();
  if (!queue.length) {
    const empty = document.createElement("p"); empty.className = "empty"; empty.textContent = "No uploadable QCs loaded."; $("queue").append(empty);
  }
  for (const qc of queue) {
    const card = document.createElement("div"); card.className = "qc";
    const meta = document.createElement("div");
    const name = document.createElement("strong"); name.textContent = qc.jobNumber ? `Job ${qc.jobNumber}` : qc.accountNumber ? `Account ${qc.accountNumber}` : "Field inspection";
    const details = document.createElement("small");
    const workflow = qc.workflow === "follow_up" ? "Correction follow-up" : qc.outcome === "fail" ? "Failed observation" : "Passing observation";
    details.textContent = `Tech ${qc.techId} · ${qc.photos.length} photos · ${workflow}`;
    const badge = document.createElement("span"); badge.className = `badge ${qc.observationLinkRequired ? "link-required" : qc.uploadStatus}`; badge.textContent = qc.observationLinkRequired ? "Needs observation ID" : qc.uploadStatus === "failed" ? "Retry needed" : qc.uploadStatus === "uploaded" ? "Uploaded" : "Ready";
    meta.append(name, details);
    card.append(meta, badge); $("queue").append(card);
    if (qc.observationLinkRequired) {
      card.classList.add("link-required");
      const recovery = document.createElement("div"); recovery.className = "observation-link";
      const help = document.createElement("small"); help.textContent = "Open the completed failed observation in Catalyst and copy the numeric id= value from its URL.";
      const controls = document.createElement("div");
      const input = document.createElement("input"); input.inputMode = "numeric"; input.pattern = "[0-9]*"; input.placeholder = "Observation ID"; input.setAttribute("aria-label", `Catalyst observation ID for job ${qc.jobNumber}`);
      const button = document.createElement("button"); button.textContent = "Verify & link";
      button.addEventListener("click", () => action(async () => {
        await send("LINK_FOLLOW_UP_OBSERVATION", { qcId: qc.id, observationId: input.value.trim() });
      }));
      controls.append(input, button); recovery.append(help, controls); card.append(recovery);
    }
  }
  const logs = state.logs || [];
  $("log-count").textContent = String(logs.length);
  $("logs").replaceChildren();
  if (!logs.length) {
    const empty = document.createElement("p"); empty.className = "empty"; empty.textContent = "No activity recorded yet."; $("logs").append(empty);
  }
  for (const entry of [...logs].reverse()) {
    const item = document.createElement("article"); item.className = `log-entry ${entry.level}`;
    const meta = document.createElement("div"); meta.className = "log-meta";
    const time = document.createElement("time"); time.textContent = new Date(entry.at).toLocaleTimeString();
    const step = document.createElement("strong"); step.textContent = entry.step;
    const level = document.createElement("span"); level.textContent = entry.level.toUpperCase();
    meta.append(time, step, level);
    const message = document.createElement("pre"); message.textContent = entry.message;
    item.append(meta, message); $("logs").append(item);
  }
}

async function refreshState() {
  const result = await send("GET_STATE");
  state = result;
  render();
}

async function action(callback, errorTarget = "status") {
  try {
    const target = $(errorTarget);
    if (target && errorTarget === "auth-error") target.hidden = true;
    await callback();
    await refreshState();
  } catch (error) {
    const target = $(errorTarget);
    if (target) {
      target.textContent = error.message;
      target.hidden = false;
    }
  }
}

$("login-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void action(async () => {
    const techId = $("admin-tech-id").value.trim().toUpperCase();
    const pin = $("admin-pin").value.trim();
    await send("CONNECT", { techId, pin });
    $("admin-pin").value = "";
    await send("REFRESH");
  }, "auth-error");
});
$("disconnect").addEventListener("click", () => action(() => send("DISCONNECT")));
$("download-update").addEventListener("click",()=>action(()=>send("OPEN_UPDATE")));
$("check-update").addEventListener("click",()=>action(()=>send("CHECK_UPDATE")));

$("settings-toggle").addEventListener("click", () => {
  const expanded = $("settings-toggle").getAttribute("aria-expanded") === "true";
  $("settings-toggle").setAttribute("aria-expanded", String(!expanded));
  $("upload-settings").hidden = expanded;
});

$("refresh").addEventListener("click", () => action(() => send("REFRESH")));
$("start").addEventListener("click", () => action(() => send("START")));
$("stop").addEventListener("click", () => action(() => send("STOP")));
$("ack-review").addEventListener("click", () => action(() => send("ACK_REVIEW")));
$("confirm-reviewed").addEventListener("click", () => action(() => send("CONFIRM_REVIEWED_UPLOAD")));
$("clear-log").addEventListener("click", () => action(() => send("CLEAR_LOGS")));
$("copy-log").addEventListener("click", () => action(async () => {
  const text = (state.logs || []).map((entry) => `${entry.at} [${entry.level.toUpperCase()}] ${entry.step}: ${entry.message}`).join("\n");
  await navigator.clipboard.writeText(text);
}));
$("qc-delay").addEventListener("input", () => {
  const seconds = DELAY_OPTIONS[Number($("qc-delay").value)] || 30;
  $("delay-value").textContent = `${seconds} seconds`;
});
$("qc-delay").addEventListener("change", () => action(() => {
  const seconds = DELAY_OPTIONS[Number($("qc-delay").value)] || 30;
  return send("SET_DELAY", { seconds });
}));
$("ride-along-percentage").addEventListener("input", () => {
  $("ride-along-value").textContent = `${$("ride-along-percentage").value}%`;
});
$("ride-along-percentage").addEventListener("change", () => action(() => {
  const percentage = Number($("ride-along-percentage").value);
  return send("SET_RIDE_ALONG_PERCENTAGE", { percentage });
}));
chrome.storage.onChanged.addListener(() => { void refreshState(); });
void (async () => {
  try {
    await send("CHECK_UPDATE");
    await refreshState();
    if (state.hasAuth && state.updateInfo?.status==='current') { await send("REFRESH"); await refreshState(); }
  } catch (error) {
    await refreshState().catch(() => {});
    const target = state.hasAuth ? $("status") : $("auth-error");
    target.textContent = error.message;
    target.hidden = false;
  }
})();

$("resume-review").addEventListener("click", () => action(() => send("RESUME_REVIEW")));
