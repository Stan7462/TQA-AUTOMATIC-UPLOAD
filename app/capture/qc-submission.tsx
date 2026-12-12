"use client";

import {compactJpeg, savedImageAsJpeg} from "@/lib/qc-image";
import CompanyAccessBanner from "@/app/company-access-banner";
import { useEffect, useRef, useState } from "react";
import { Camera, Check, ChevronRight, FileText, Flashlight, FlashlightOff, ImagePlus, LogOut, MapPin, RotateCcw, Send, Trash2, X } from "lucide-react";
import { screenshotAddress } from "@/lib/address-ocr";
import { sixDigitJobNumber } from "@/lib/job-number-ocr";
import { fiscalDeadline, fiscalMonthBounds, fiscalMonthKey } from "@/lib/fiscal-month";
import { deleteQcDraft, readQcDraft, writeQcDraft, type QcDraft } from "@/lib/qc-draft";
import type { QcLocation } from "@/lib/qc-location";

import MonthlyGoalProgress from "./monthly-goal-progress";
import TechnicianMenu, { type TechnicianQcCounts } from "./technician-menu";

const MAX_SCREENSHOT_BYTES = 15 * 1024 * 1024;
const MAX_SCREENSHOT_OUTPUT_BYTES = 250 * 1024;
const MAX_LIVE_PHOTO_BYTES = 200 * 1024;
const MAX_INITIAL_PHOTOS = 7;
const MAX_CORRECTION_PHOTOS = 10;
const DEFAULT_MONTHLY_QC_GOAL = 5;
const MAX_CAMERA_ZOOM = 5;
type QcCounts = TechnicianQcCounts;

function drawCaptureTimestamp(context: CanvasRenderingContext2D, width: number, height: number, takenAt: Date) {
  const date = `${takenAt.getMonth() + 1}/${takenAt.getDate()}/${String(takenAt.getFullYear()).slice(-2)}`;
  const time = takenAt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const stamp = `${date}  ·  ${time}`;
  const fontSize = Math.min(28, Math.max(15, Math.round(width * 0.024)));
  const paddingX = Math.round(fontSize * 0.65);
  const paddingY = Math.round(fontSize * 0.42);
  const margin = Math.max(8, Math.round(width * 0.018));
  context.font = `600 ${fontSize}px system-ui, sans-serif`;
  const boxWidth = Math.min(width - margin * 2, Math.ceil(context.measureText(stamp).width + paddingX * 2));
  const boxHeight = Math.ceil(fontSize + paddingY * 2);
  const top = height - margin - boxHeight;
  context.fillStyle = "rgba(8, 25, 38, 0.72)";
  context.beginPath();
  context.roundRect(margin, top, boxWidth, boxHeight, Math.round(boxHeight / 2));
  context.fill();
  context.fillStyle = "#fff";
  context.textBaseline = "middle";
  context.fillText(stamp, margin + paddingX, top + boxHeight / 2, boxWidth - paddingX * 2);
}

function ImagePreview({ blob, alt, interactive = true }: { blob: Blob; alt: string; interactive?: boolean }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  if (!url) return null;
  return interactive ? <button type="button" className="image-preview-trigger" aria-label={`Enlarge ${alt}`}><img src={url} alt=""/></button> : <img src={url} alt={alt}/>;
}

async function screenshotAsJpeg(file: File): Promise<Blob> {
  if (!file.type.startsWith("image/") || file.size > MAX_SCREENSHOT_BYTES) {
    throw new Error("Choose an account screenshot image smaller than 15 MB.");
  }
  let source: ImageBitmap | HTMLImageElement;
  let temporaryUrl: string | null = null;
  try {
    source = await createImageBitmap(file);
  } catch {
    temporaryUrl = URL.createObjectURL(file);
    const image = new Image();
    image.src = temporaryUrl;
    try { await image.decode(); } catch {
      URL.revokeObjectURL(temporaryUrl);
      throw new Error("This screenshot could not be opened. Choose a JPG or PNG image.");
    }
    source = image;
  }
  const bitmap = typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap;
  const width = bitmap ? (source as ImageBitmap).width : (source as HTMLImageElement).naturalWidth;
  const height = bitmap ? (source as ImageBitmap).height : (source as HTMLImageElement).naturalHeight;
  if (!width || !height) throw new Error("This screenshot could not be opened.");
  const scale = Math.min(1, 1600 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  canvas.getContext("2d")?.drawImage(source, 0, 0, canvas.width, canvas.height);
  if (bitmap) (source as ImageBitmap).close();
  if (temporaryUrl) URL.revokeObjectURL(temporaryUrl);
  return compactJpeg(canvas, MAX_SCREENSHOT_OUTPUT_BYTES);
}

async function recognizeJobNumber(file: File, onProgress: (progress: number) => void): Promise<{ jobNumber: string | null; address: string | null } | null> {
  let worker: import("tesseract.js").Worker | undefined;
  let ended = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let partial: { jobNumber: string | null; address: string | null } | null = null;
  let rejectWorkerError: (error: Error) => void = () => {};
  const workerFailure = new Promise<never>((_, reject) => { rejectWorkerError = reject; });
  const scan = async () => {
    const { createWorker } = await import("tesseract.js");
    if (ended) return null;
    worker = await createWorker("eng", 1, {
      workerPath: "/ocr/worker.min.js",
      corePath: "/ocr",
      langPath: "/ocr",
      // Vinext reserves .gz URLs for HTTP compression sidecars. The .traineddata
      // file retains gzip bytes; Tesseract detects and decompresses their header.
      gzip: false,
      // Initialization errors do not always reject createWorker in Tesseract.
      // Surface them immediately instead of waiting for our timeout.
      errorHandler: (cause) => rejectWorkerError(new Error(String(cause))),
      logger: (message) => {
        if (!ended && message.status === "recognizing text") onProgress(Math.max(1, Math.min(99, Math.round(message.progress * 100))));
      },
    });
    if (ended) { await worker.terminate(); return null; }
    const result = await worker.recognize(file);
    const extracted = { jobNumber: sixDigitJobNumber(result.data.text, result.data.confidence), address: screenshotAddress(result.data.text, result.data.confidence) };
    partial = extracted;
    if (!extracted.address && !ended) {
      // Account screenshots place the service address above the account/contact
      // fields. Retry that region with sparse-text segmentation for dark screens.
      const image = new Image();
      const url = URL.createObjectURL(file);
      try {
        image.src = url;
        await image.decode();
        await worker.setParameters({ tessedit_pageseg_mode: "11" as import("tesseract.js").PSM });
        const retry = await Promise.race([
          worker.recognize(file, { rectangle: { left: 0, top: 0, width: image.naturalWidth, height: Math.ceil(image.naturalHeight * 0.6) } }),
          new Promise<null>(resolve => { retryTimer = setTimeout(() => resolve(null), 8_000); }),
        ]);
        if (retry) {
          extracted.address = screenshotAddress(retry.data.text, retry.data.confidence);
          extracted.jobNumber ||= sixDigitJobNumber(retry.data.text, retry.data.confidence);
        }
      } catch { /* Keep the first scan; address detection never blocks uploading. */ }
      finally { URL.revokeObjectURL(url); clearTimeout(retryTimer); }
    }
    return extracted;
  };
  try {
    return await Promise.race([
      scan(),
      workerFailure,
      new Promise<{ jobNumber: string | null; address: string | null }>((resolve, reject) => { timer = setTimeout(() => partial ? resolve(partial) : reject(new Error("Job-number scan timed out.")), 30_000); }),
    ]);
  } finally {
    ended = true;
    clearTimeout(timer);
    clearTimeout(retryTimer);
    if (worker) await worker.terminate();
  }
}

class UploadFailure extends Error {
  constructor(message: string, readonly retryable: boolean) { super(message); }
}

async function imageBase64(image: Blob): Promise<string> {
  const bytes = new Uint8Array(await image.arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 8192) binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  return btoa(binary);
}

async function sendQcStep(body: Record<string, unknown>): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 45_000);
    try {
      const response = await fetch("/api/qc-upload", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        cache: "no-store", credentials: "same-origin", signal: controller.signal,
      });
      const result = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new UploadFailure(result?.error || "Could not save this picture.", response.status >= 500);
      return;
    } catch (cause) {
      const failure = cause instanceof UploadFailure ? cause : new UploadFailure(controller.signal.aborted ? "The upload timed out." : "The connection dropped during upload.", true);
      if (!failure.retryable || attempt === 2) throw failure;
      await new Promise((resolve) => window.setTimeout(resolve, 1200 * (attempt + 1)));
    } finally {
      window.clearTimeout(timeout);
    }
  }
}

function QcRequirements({ monthlyGoal }: { monthlyGoal: number }) {
  return <details className="qc-requirements">
    <summary><FileText size={20}/><span>QC Requirements and rules.</span><ChevronRight className="qc-requirements-chevron" size={19}/></summary>
    <div className="qc-requirements-content">
      <h2>📸 QC PHOTO REQUIREMENTS</h2>
      <p><strong>Each technician must submit {monthlyGoal} approved QCs per month.</strong></p>
      <section>
        <h3>🏠 SINGLE DWELLING UNIT — 5 PHOTOS REQUIRED</h3>
        <ol>
          <li><strong>TAP 🤳</strong><ul><li>New connector</li><li>Drop tag</li><li>All TAP ports used or terminated</li><li>No splitters</li></ul></li>
          <li><strong>GROUND BLOCK 🤳</strong><ul><li>Connected to house box</li><li>New connectors</li><li>Green ground wire</li><li>Green ground tag</li></ul></li>
          <li><strong>GROUND CLAMP / STRAP 🤳</strong><ul><li>Connected to electrical meter</li><li>Green ground tag</li></ul></li>
          <li><strong>JOB SCREENSHOT 🤳</strong><ul><li>Job address visible</li><li>Signal passing while closing the job</li></ul></li>
          <li><strong>HOUSE 🤳</strong><ul><li>Full house photo</li><li>House number clearly visible</li></ul></li>
        </ol>
      </section>
      <section>
        <h3>🏢 APARTMENTS — 3 PHOTOS REQUIRED</h3>
        <ol>
          <li><strong>TAP 🤳</strong><ul><li>New connector</li><li>Drop tag</li><li>All TAP ports used or terminated</li><li>No splitters</li></ul></li>
          <li><strong>JOB SCREENSHOT 🤳</strong><ul><li>Job address visible</li><li>Signal passing while closing the job</li></ul></li>
          <li><strong>APARTMENT DOOR 🤳</strong><ul><li>Apartment door visible</li><li>Apartment number clearly visible</li></ul></li>
        </ol>
      </section>
      <p className="qc-requirements-warning">⚠️ QC WILL NOT BE ACCEPTED IF ANY REQUIRED PHOTO OR ITEM IS MISSING.</p>
    </div>
  </details>;
}

export default function QcSubmission({ signedInTechId }: { signedInTechId: string }) {
  const screenshotInput = useRef<HTMLInputElement>(null);
  const cameraStarting = useRef(false);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const pinch = useRef<{ distance: number; zoom: number } | null>(null);
  const pinchCooldownUntil = useRef(0);
  const techId = signedInTechId;
  const draftRef = useRef<QcDraft | null>(null);
  if (!draftRef.current) draftRef.current = { techId, fiscalMonth: fiscalMonthKey(), submissionId: crypto.randomUUID(), redoSourceId: null, redoChanged: false, jobNumber: "", screenshot: null, photos: [], location: null, updatedAt: Date.now() };
  const draftWrites = useRef<Promise<void>>(Promise.resolve());
  const draftTimer = useRef<number | null>(null);
  const draftRevision = useRef(0);
  const screenshotProcessing = useRef(false);
  const clearingDraft = useRef(false);
  const navigationLock = useRef(false);
  const locationRequest = useRef<Promise<QcLocation> | null>(null);
  const resetDialog = useRef<HTMLDialogElement>(null);
  const logoutDialog = useRef<HTMLDialogElement>(null);
  const resetCancel = useRef<HTMLButtonElement>(null);
  const [resetConfirmation, setResetConfirmation] = useState(false);
  const [resetMessage, setResetMessage] = useState("");
  const [resetError, setResetError] = useState("");
  const [jobNumber, setJobNumber] = useState("");
  const [submissionId, setSubmissionId] = useState(draftRef.current.submissionId);
  const [screenshot, setScreenshot] = useState<Blob | null>(null);
  const [photos, setPhotos] = useState<Blob[]>([]);
  const [location, setLocation] = useState<QcLocation | null>(null);
  const [locationChecking, setLocationChecking] = useState(false);
  const [draftReady, setDraftReady] = useState(false);
  const [draftStatus, setDraftStatus] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [torchBusy, setTorchBusy] = useState(false);
  const torchChanging = useRef(false);
  const [cameraZoom, setCameraZoom] = useState(1);
  const [taking, setTaking] = useState(false);
  const [processingScreenshot, setProcessingScreenshot] = useState(false);
  const [screenshotReading, setScreenshotReading] = useState(0);
  const [screenshotReadingMessage, setScreenshotReadingMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [logoutBusy, setLogoutBusy] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadLabel, setUploadLabel] = useState("");
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [today, setToday] = useState<Date | null>(null);
  const [progress, setProgress] = useState<{ techId: string; month: string; approved: number; monthlyGoal: number } | null>(null);
  const [progressError, setProgressError] = useState("");
  const [qcCounts, setQcCounts] = useState<QcCounts | null>(null);
  const [flash, setFlash] = useState(0);
  const [captured, setCaptured] = useState<{ blob: Blob; number: number } | null>(null);
  useEffect(() => {
    let active = true;
    void readQcDraft(techId).then((draft) => {
      if (!active) return;
      if (draft) {
        const savedJobNumber = draft.jobNumber.replace(/\D/g, "").slice(0, 6);
        draftRef.current = { ...draft, jobNumber: savedJobNumber };
        setSubmissionId(draft.submissionId);
        setJobNumber(savedJobNumber);
        setScreenshot(draft.screenshot);
        setPhotos(draft.photos);
        setLocation(draft.location);
        setDraftStatus("saved");
        if (draft.recoveryWarning) setError(draft.recoveryWarning);
      }
      setDraftReady(true);
    }).catch(() => {
      if (active) { setDraftReady(true); setDraftStatus("failed"); }
    });
    return () => { active = false; if (draftTimer.current !== null) window.clearTimeout(draftTimer.current); };
  }, [techId]);

  useEffect(() => {
    if (!resetConfirmation || !resetDialog.current) return;
    const dialog = resetDialog.current;
    const previousOverflow = document.body.style.overflow;
    dialog.showModal();
    resetCancel.current?.focus();
    document.body.style.overflow = "hidden";
    return () => {
      dialog.close();
      document.body.style.overflow = previousOverflow;
    };
  }, [resetConfirmation]);

  function queueDraftSave(next: QcDraft): Promise<boolean> {
    const snapshot = { ...next, updatedAt: Date.now() };
    draftRef.current = snapshot;
    const revision = ++draftRevision.current;
    setDraftStatus("saving");
    const pending = draftWrites.current.then(() => writeQcDraft(snapshot)).then(() => {
      if (revision === draftRevision.current) setDraftStatus("saved");
      return true;
    }).catch(() => {
      if (revision === draftRevision.current) setDraftStatus("failed");
      return false;
    });
    draftWrites.current = pending.then(() => undefined);
    return pending;
  }

  function captureQcLocation(force = false): Promise<QcLocation> {
    if (!force && draftRef.current!.location) return Promise.resolve(draftRef.current!.location);
    if (locationRequest.current) return locationRequest.current;
    if (force) {
      draftRef.current = { ...draftRef.current!, location: null };
      setLocation(null);
    }
    setLocationChecking(true);
    const capturedAt = Date.now();
    const request = new Promise<QcLocation>((resolve) => {
      if (!navigator.geolocation) { resolve({ status: "unavailable", capturedAt }); return; }
      const success = (position: GeolocationPosition) => resolve({ status: "verified", latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy, capturedAt });
      navigator.geolocation.getCurrentPosition(success, (error) => {
        if (error.code === error.PERMISSION_DENIED) { resolve({ status: "unavailable", capturedAt }); return; }
        navigator.geolocation.getCurrentPosition(success, () => resolve({ status: "unavailable", capturedAt }), { enableHighAccuracy: false, timeout: 6_000, maximumAge: 5 * 60_000 });
      }, { enableHighAccuracy: true, timeout: 8_000, maximumAge: 60_000 });
    });
    locationRequest.current = request;
    void request.then(async (result) => {
      setLocation(result);
      await queueDraftSave({ ...draftRef.current!, location: result });
    }).finally(() => { locationRequest.current = null; setLocationChecking(false); });
    return request;
  }

  function changeJobNumber(value: string) {
    const digits = value.replace(/\D/g, "").slice(0, 6);
    setJobNumber(digits);
    const changed = digits !== draftRef.current!.jobNumber;
    draftRef.current = { ...draftRef.current!, jobNumber: digits, redoChanged: draftRef.current!.redoChanged || (!!draftRef.current!.redoSourceId && changed) };
    setDraftStatus("saving");
    if (draftTimer.current !== null) window.clearTimeout(draftTimer.current);
    draftTimer.current = window.setTimeout(() => { draftTimer.current = null; void queueDraftSave(draftRef.current!); }, 300);
  }


  function saveJobNumberNow() {
    if (draftTimer.current === null) return;
    window.clearTimeout(draftTimer.current);
    draftTimer.current = null;
    void queueDraftSave(draftRef.current!);
  }

  async function navigateToQcPage(href: string) {
    if (navigationLock.current || busy || taking || screenshotProcessing.current || logoutBusy || clearingDraft.current) return;
    navigationLock.current = true;
    setBusy(true);
    setError("");
    try {
      if (draftTimer.current !== null) { window.clearTimeout(draftTimer.current); draftTimer.current = null; }
      if (!submitted && !await queueDraftSave(draftRef.current!)) {
        setError("Your unfinished QC could not be saved. Keep this page open and try again before leaving.");
        return;
      }
      await draftWrites.current;
      window.location.assign(href);
    } finally {
      navigationLock.current = false;
      setBusy(false);
    }
  }
  useEffect(() => { setToday(new Date()); const timer = window.setInterval(() => setToday(new Date()), 60_000); return () => window.clearInterval(timer); }, []);
  useEffect(() => { if (!captured) return; const timer = window.setTimeout(() => setCaptured(null), 820); return () => window.clearTimeout(timer); }, [captured]);
  useEffect(() => {
    if (!cameraOn) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") stopCamera(); };
    window.addEventListener("keydown", onKeyDown);
    const preview = video.current;
    const media = stream.current;
    let active = true;
    let frameRequest: number | undefined;
    let paintRequest = 0;
    let startupTimer: number | undefined;
    const isCurrent = () => active && stream.current === media;
    const showPreview = () => {
      if (!isCurrent() || !preview?.videoWidth || !preview.videoHeight) return;
      // Let the fullscreen video layout settle before revealing its first frame.
      paintRequest = window.requestAnimationFrame(() => {
        paintRequest = window.requestAnimationFrame(() => {
          if (!isCurrent()) return;
          window.clearTimeout(startupTimer);
          setCameraReady(true);
        });
      });
    };
    if (preview && media) {
      preview.srcObject = media;
      startupTimer = window.setTimeout(() => {
        if (!isCurrent()) return;
        stopCamera();
        setError("The camera preview did not start. Please open the camera again.");
      }, 20_000);
      if (typeof preview.requestVideoFrameCallback === "function") {
        frameRequest = preview.requestVideoFrameCallback(showPreview);
      }
      void preview.play().then(() => {
        if (!isCurrent() || typeof preview.requestVideoFrameCallback === "function") return;
        // Older browsers: wait for playback and a decoded frame, not metadata alone.
        const waitForFrame = () => {
          if (!isCurrent()) return;
          if (preview.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && preview.videoWidth && preview.videoHeight) showPreview();
          else paintRequest = window.requestAnimationFrame(waitForFrame);
        };
        waitForFrame();
      }).catch(() => {
        if (!isCurrent()) return;
        stopCamera();
        setError("The camera could not start. Close other camera apps and try again.");
      });
    }
    return () => {
      active = false;
      window.clearTimeout(startupTimer);
      window.cancelAnimationFrame(paintRequest);
      if (frameRequest !== undefined) preview?.cancelVideoFrameCallback(frameRequest);
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [cameraOn]);
  useEffect(() => {
    let controller: AbortController | null = null;
    async function refreshQcCounts() {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      try {
        const currentMonth = fiscalMonthBounds(fiscalMonthKey());
        const response = await fetch(`/api/profile?count=1&start=${currentMonth.start}&end=${currentMonth.end}`, { cache: "no-store", signal: current.signal });
        if (!response.ok) throw new Error("Could not load QC counts.");
        const result = await response.json() as { techId: string } & QcCounts;
        if (!current.signal.aborted && result.techId === techId) setQcCounts({ unreadFeedback:result.unreadFeedback??0, allQcs: result.allQcs, captured: result.captured, uploaded: result.uploaded, rejected: result.rejected, needsCorrection: result.needsCorrection ?? 0, urgentRejectedAt: result.urgentRejectedAt });
      } catch {
        // Keep the last known unread-note count during a temporary connection failure.
      }
    }
    void refreshQcCounts();
    const interval = window.setInterval(() => void refreshQcCounts(), 30_000);
    const onFocus = () => void refreshQcCounts();
    const onVisible = () => { if (document.visibilityState === "visible") void refreshQcCounts(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => { controller?.abort(); window.clearInterval(interval); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onVisible); };
  }, [techId]);
  const deadline = today ? fiscalDeadline(today) : null;
  const validTechId = /^[A-Z0-9_-]{3,32}$/.test(techId);
  const month = today ? fiscalMonthKey(today) : null;
  const hasCurrentProgress = progress?.techId === techId && progress.month === month;
  const approvedQcs = hasCurrentProgress ? progress.approved : null;
  const monthlyGoal = hasCurrentProgress ? progress.monthlyGoal : DEFAULT_MONTHLY_QC_GOAL;
  const validJobNumber = /^\d{1,6}$/.test(jobNumber);
  const redoNeedsChange = !!draftRef.current?.redoSourceId && !draftRef.current.redoChanged;
  const correctionMode = Boolean(draftRef.current?.redoSourceId);
  const inspectionCorrection = correctionMode && Boolean(draftRef.current?.inspectedBy);
  const hasRequiredIdentity = validJobNumber || inspectionCorrection && Boolean(draftRef.current?.accountNumber || draftRef.current?.address);
  const minPhotos = correctionMode ? 1 : 2;
  const maxPhotos = correctionMode ? MAX_CORRECTION_PHOTOS : MAX_INITIAL_PHOTOS;
  const submitHint = processingScreenshot ? "Reading your screenshot…" : !screenshot && !inspectionCorrection ? "Add your account screenshot." : !hasRequiredIdentity ? "Check or enter the job number." : taking ? "Finishing your photo…" : cameraOn ? "Close the camera to submit." : redoNeedsChange ? "Change the job number or at least one picture before resubmitting." : "";
  const ready = validTechId && hasRequiredIdentity && (!!screenshot || inspectionCorrection) && photos.length >= minPhotos && photos.length <= maxPhotos && !redoNeedsChange;

  useEffect(() => {
    if (!draftReady || !month || draftRef.current?.fiscalMonth === month) return;
    pinch.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    if (video.current) video.current.srcObject = null;
    setCameraReady(false); setCameraOn(false); setTorchSupported(false); setTorchOn(false); setTorchBusy(false);
    const fresh: QcDraft = { techId, fiscalMonth: month, submissionId: crypto.randomUUID(), redoSourceId: null, redoChanged: false, jobNumber: "", screenshot: null, photos: [], location: null, updatedAt: Date.now() };
    draftRef.current = fresh;
    setSubmissionId(fresh.submissionId); setJobNumber(""); setScreenshot(null); setPhotos([]); setLocation(null);
    setScreenshotReadingMessage(""); setSubmitted(false); setResetMessage("New fiscal month started. Your QC form was reset.");
    draftWrites.current = draftWrites.current.then(() => deleteQcDraft(techId));
  }, [draftReady, month, techId]);

  useEffect(() => {
    if (!validTechId || !month) { setProgress(null); setProgressError(""); return; }
    let controller: AbortController | null = null;
    setProgress(null); setProgressError("");
    async function refresh() {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      const { start, end } = fiscalMonthBounds(month!);
      try {
        const response = await fetch(`/api/qc-progress?techId=${encodeURIComponent(techId)}&start=${start}&end=${end}`, { cache: "no-store", signal: current.signal });
        const result = await response.json() as { approved?: number; monthlyGoal?: number; error?: string };
        if (!response.ok) throw new Error(result.error || "Could not load approved QC progress.");
        const monthlyGoal = Number.isInteger(result.monthlyGoal) && (result.monthlyGoal ?? 0) >= 1 && (result.monthlyGoal ?? 0) <= 99 ? result.monthlyGoal! : DEFAULT_MONTHLY_QC_GOAL;
        if (!current.signal.aborted) { setProgress({ techId, month: month!, approved: result.approved ?? 0, monthlyGoal }); setProgressError(""); }
      } catch (cause) {
        if (!current.signal.aborted) setProgressError(cause instanceof Error ? cause.message : "Could not load approved QC progress.");
      }
    }
    const first = window.setTimeout(() => void refresh(), 350);
    const interval = window.setInterval(() => void refresh(), 60_000);
    const onFocus = () => void refresh();
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => { window.clearTimeout(first); window.clearInterval(interval); controller?.abort(); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onVisible); };
  }, [techId, validTechId, month]);

  function stopCamera() {
    pinch.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    if (video.current) video.current.srcObject = null;
    setCameraReady(false);
    setCameraOn(false);
    setTorchSupported(false); setTorchOn(false); setTorchBusy(false);
  }
  async function startNewQc() {
    if (!draftReady || busy || taking || screenshotProcessing.current || logoutBusy || clearingDraft.current) return;
    if (!resetConfirmation) return;
    clearingDraft.current = true;
    setBusy(true);
    setResetError("");
    setResetMessage("");
    stopCamera();
    try {
      const nextId = crypto.randomUUID();
      if (draftTimer.current !== null) {
        window.clearTimeout(draftTimer.current);
        draftTimer.current = null;
      }
      // Delete after queued saves so an older write cannot restore this draft.
      ++draftRevision.current;
      const removal = draftWrites.current.then(() => deleteQcDraft(techId));
      draftWrites.current = removal.catch(() => undefined);
      await removal;
      locationRequest.current = null;
      draftRef.current = { techId, fiscalMonth: fiscalMonthKey(), submissionId: nextId, redoSourceId: null, redoChanged: false, jobNumber: "", screenshot: null, photos: [], location: null, updatedAt: Date.now() };
      setSubmissionId(nextId);
      setJobNumber("");
      setScreenshot(null);
      setPhotos([]);
      setLocation(null);
      setLocationChecking(false);
      setSubmitted(false);
      setScreenshotReading(0);
      setScreenshotReadingMessage("");
      setUploadProgress(null);
      setUploadLabel("");
      setError("");
      setLogoutError("");
      setCameraZoom(1);
      setCaptured(null);
      setFlash(0);
      pinchCooldownUntil.current = 0;
      setDraftStatus("idle");
      setResetMessage("Ready for a new QC. Take live photos or upload the screenshot when ready.");
      setResetConfirmation(false);
    } catch {
      setDraftStatus("failed");
      setResetError("Could not clear the saved draft. Your pictures are still here; please try again.");
    } finally {
      clearingDraft.current = false;
      setBusy(false);
    }
  }

  async function logOut() {
    if (busy || taking || processingScreenshot || logoutBusy) return;
    setLogoutBusy(true);
    setLogoutError("");
    try {
      if (draftTimer.current !== null) {
        window.clearTimeout(draftTimer.current);
        draftTimer.current = null;
      }
      if (!submitted && !await queueDraftSave(draftRef.current!)) {
        throw new Error("Could not save your unfinished QC on this phone. Keep this page open and try again.");
      }
      await draftWrites.current;
      stopCamera();
      const response = await fetch("/api/profile/logout", { method: "POST" });
      if (!response.ok) throw new Error("Could not log out. Check your connection and try again.");
      window.location.replace("/login");
    } catch (cause) {
      setLogoutError(cause instanceof Error ? cause.message : "Could not log out.");
      setLogoutBusy(false);
    }
  }
  function pinchDistance(touches: React.TouchList) {
    return Math.hypot(touches[0].clientX - touches[1].clientX, touches[0].clientY - touches[1].clientY);
  }
  function beginPinch(touches: React.TouchList) {
    if (touches.length !== 2) return;
    pinch.current = { distance: Math.max(1, pinchDistance(touches)), zoom: cameraZoom };
    pinchCooldownUntil.current = Date.now() + 350;
  }
  function movePinch(touches: React.TouchList) {
    if (touches.length !== 2) { pinch.current = null; return; }
    if (!pinch.current) beginPinch(touches);
    if (!pinch.current) return;
    const nextZoom = Math.min(MAX_CAMERA_ZOOM, Math.max(1, pinch.current.zoom * pinchDistance(touches) / pinch.current.distance));
    setCameraZoom(Math.round(nextZoom * 100) / 100);
    pinchCooldownUntil.current = Date.now() + 350;
  }
  useEffect(() => () => stream.current?.getTracks().forEach((track) => track.stop()), []);

  async function chooseScreenshot(file?: File) {
    if (!file || screenshotProcessing.current) return;
    const previousStatus = draftStatus;
    screenshotProcessing.current = true;
    setResetMessage("");
    setResetError("");
    setProcessingScreenshot(true);
    setScreenshotReading(0);
    setScreenshotReadingMessage("Reading the job number from this screenshot…");
    setDraftStatus("saving");
    setError("");
    try {
      // Decode/validate the screenshot first; OCR still reads the original file.
      const image = await screenshotAsJpeg(file);
      let detectedJobNumber: string | null = null;
      let address: string | null = null;
      let recognitionFailed = false;
      try {
        const extracted = await recognizeJobNumber(file, setScreenshotReading);
        detectedJobNumber = extracted?.jobNumber ?? null;
        address = extracted?.address ?? null;
      } catch {
        recognitionFailed = true;
      }
      if (draftTimer.current !== null) { window.clearTimeout(draftTimer.current); draftTimer.current = null; }
      const existingJobNumber = draftRef.current!.jobNumber;
      const nextJobNumber = detectedJobNumber || existingJobNumber || "";
      await queueDraftSave({ ...draftRef.current!, jobNumber: nextJobNumber, address, screenshot: image, redoChanged: draftRef.current!.redoChanged || !!draftRef.current!.redoSourceId });
      if (detectedJobNumber) setJobNumber(detectedJobNumber);
      setScreenshot(image);
      setScreenshotReading(100);
      setScreenshotReadingMessage(detectedJobNumber
        ? existingJobNumber && existingJobNumber !== detectedJobNumber
          ? `Job number updated to ${detectedJobNumber}. Please verify it.`
          : existingJobNumber
            ? `Job number ${detectedJobNumber} matches the screenshot.`
            : `Job number ${detectedJobNumber} was filled in. Please verify it.`
        : recognitionFailed
          ? "Screenshot saved. The job number could not be read; enter it manually."
          : "Screenshot saved. No clear six-digit job number was found; enter it manually.");
    }
    catch (cause) {
      setDraftStatus(previousStatus);
      setScreenshotReadingMessage("");
      setError(cause instanceof Error ? cause.message : "Could not open the screenshot.");
    }
    finally { screenshotProcessing.current = false; setProcessingScreenshot(false); }
  }

  async function startCamera() {
    if (cameraStarting.current || cameraOn || busy || taking || logoutBusy || clearingDraft.current || screenshotProcessing.current || photos.length >= maxPhotos) return;
    setError("");
    if (!validTechId) { setError("Sign in again before taking QC photos."); return; }
    if (!navigator.mediaDevices?.getUserMedia) { setError("This browser cannot open the camera. Use a current browser on your phone."); return; }
    cameraStarting.current = true;
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
      stream.current = media;
      const track = media.getVideoTracks()[0];
      const capabilities = track?.getCapabilities?.() as (MediaTrackCapabilities & { torch?: boolean }) | undefined;
      let supportsTorch = capabilities?.torch === true;
      if (supportsTorch && (track.getSettings() as MediaTrackSettings & { torch?: boolean }).torch === true) {
        try { await track.applyConstraints({ advanced: [{ torch: false } as MediaTrackConstraintSet] }); }
        catch { supportsTorch = false; }
      }
      setTorchSupported(supportsTorch);
      setTorchOn(false); setTorchBusy(false);
      setCameraReady(false);
      setCameraZoom(1);
      setCameraOn(true);
    } catch { stopCamera(); setError("Allow camera access in your browser, then try again."); }
    finally { cameraStarting.current = false; }
  }

  async function toggleTorch() {
    const media = stream.current;
    const track = media?.getVideoTracks()[0];
    if (!track || track.readyState !== "live" || !torchSupported || torchChanging.current || taking) return;
    const next = !torchOn;
    torchChanging.current = true; setTorchBusy(true); setError("");
    try {
      const constraints = track.getConstraints();
      const advanced = (constraints.advanced ?? []).map((constraint) => {
        const withoutTorch = { ...constraint } as MediaTrackConstraintSet & { torch?: boolean };
        delete withoutTorch.torch;
        return withoutTorch;
      });
      await track.applyConstraints({ ...constraints, advanced: [...advanced, { torch: next } as MediaTrackConstraintSet] });
      if (stream.current !== media || track.readyState !== "live") return;
      const actual = (track.getSettings() as MediaTrackSettings & { torch?: boolean }).torch;
      if (typeof actual === "boolean" && actual !== next) throw new Error("Flashlight did not change");
      setTorchOn(next);
    } catch {
      if (stream.current === media) setError("Your phone could not switch the flashlight. Try again or take the picture in better light.");
    } finally {
      torchChanging.current = false;
      if (stream.current === media) setTorchBusy(false);
    }
  }

  async function takePhoto() {
    if (!cameraReady || Date.now() < pinchCooldownUntil.current || !video.current?.videoWidth || !stream.current || taking || torchChanging.current || screenshotProcessing.current || photos.length >= maxPhotos) return;
    if (!draftRef.current!.location && !locationRequest.current) void captureQcLocation();
    setTaking(true); setError(""); setCaptured(null); setFlash((current) => current + 1);
    try {
      const width = video.current.videoWidth;
      const height = video.current.videoHeight;
      const scale = Math.min(1, 1600 / Math.max(width, height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("This browser could not prepare the photo.");
      const cropWidth = width / cameraZoom;
      const cropHeight = height / cameraZoom;
      const takenAt = new Date();
      context.drawImage(video.current, (width - cropWidth) / 2, (height - cropHeight) / 2, cropWidth, cropHeight, 0, 0, canvas.width, canvas.height);
      drawCaptureTimestamp(context, canvas.width, canvas.height, takenAt);
      const photo = await compactJpeg(canvas, MAX_LIVE_PHOTO_BYTES, 1600);
      if (draftTimer.current !== null) { window.clearTimeout(draftTimer.current); draftTimer.current = null; }
      const nextPhotos = [...photos, photo];
      setPhotos(nextPhotos);
      setCaptured({ blob: photo, number: photos.length + 1 });
      navigator.vibrate?.(35);
      await queueDraftSave({ ...draftRef.current!, photos: nextPhotos, redoChanged: draftRef.current!.redoChanged || !!draftRef.current!.redoSourceId });
      if (nextPhotos.length >= maxPhotos) window.setTimeout(stopCamera, 820);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "The photo could not be captured."); }
    finally { setTaking(false); }
  }

  function removePhoto(index: number) {
    const nextPhotos = photos.filter((_, photoIndex) => photoIndex !== index);
    setPhotos(nextPhotos);
    if (draftTimer.current !== null) { window.clearTimeout(draftTimer.current); draftTimer.current = null; }
    void queueDraftSave({ ...draftRef.current!, photos: nextPhotos, redoChanged: draftRef.current!.redoChanged || !!draftRef.current!.redoSourceId });
  }

  async function submit() {
    if (!ready || (!screenshot && !inspectionCorrection) || busy || taking || screenshotProcessing.current) return;
    stopCamera(); setBusy(true); setError(""); setUploadProgress(0); setUploadLabel("Preparing pictures…");
    try {
      if (draftTimer.current !== null) { window.clearTimeout(draftTimer.current); draftTimer.current = null; }
      const images = [...(!inspectionCorrection && screenshot ? [screenshot] : []), ...photos];
      const prepared: Blob[] = [];
      for (let index = 0; index < images.length; index++) {
        let stableImage: Blob;
        try {
          stableImage = new Blob([await images[index].arrayBuffer()], { type: images[index].type || "image/jpeg" });
        } catch {
          throw new Error(index === 0
            ? "Your saved account screenshot is no longer readable. Replace it and submit again."
            : `Live photo ${index} is no longer readable. Delete it, retake it, and submit again.`);
        }
        const maxBytes = index === 0 && !inspectionCorrection ? MAX_SCREENSHOT_OUTPUT_BYTES : MAX_LIVE_PHOTO_BYTES;
        const image = stableImage.size <= maxBytes && stableImage.type === "image/jpeg" ? stableImage : await savedImageAsJpeg(stableImage, maxBytes);
        if (image.size > maxBytes) throw new Error("One of the pictures is still too large. Retake it and try again.");
        prepared.push(image);
        setUploadProgress(Math.round(10 * (index + 1) / images.length));
      }
      const preparedScreenshot = inspectionCorrection ? null : prepared[0];
      const preparedPhotos = inspectionCorrection ? prepared : prepared.slice(1);
      setScreenshot(preparedScreenshot); setPhotos(preparedPhotos);
      // A local backup is useful, but an iPhone storage failure must not block a
      // valid QC that is already in memory from reaching the server.
      await queueDraftSave({ ...draftRef.current!, screenshot: preparedScreenshot, photos: preparedPhotos });
      const redoSourceId = draftRef.current!.redoSourceId;
      const details = { techId, address: draftRef.current!.address ?? null, jobNumber: jobNumber.trim(), submissionId, redoSourceId, redoChanged: draftRef.current!.redoChanged };
      const submissionLocation = draftRef.current!.location ?? await captureQcLocation();
      for (let index = 0; index < prepared.length; index++) {
        setUploadLabel(`Uploading picture ${index + 1} of ${prepared.length}…`);
        await sendQcStep({ ...details, action: "photo", slot: index + (inspectionCorrection ? 1 : 0), image: await imageBase64(prepared[index]) });
        setUploadProgress(10 + Math.round(80 * (index + 1) / prepared.length));
      }
      setUploadLabel("Saving QC for review…");
      setUploadProgress(95);
      await sendQcStep({ ...details, action: "finalize", photoCount: preparedPhotos.length, location: submissionLocation });
      setUploadProgress(100); setUploadLabel("Upload complete");
      setQcCounts((counts) => counts ? redoSourceId ? { ...counts, captured: counts.captured + 1, needsCorrection: Math.max(0, counts.needsCorrection - 1) } : { ...counts, captured: counts.captured + 1, allQcs: counts.allQcs + 1 } : counts);
      ++draftRevision.current;
      const removeDraft = draftWrites.current.then(() => deleteQcDraft(techId));
      draftWrites.current = removeDraft.catch(() => undefined);
      try { await removeDraft; setDraftStatus("idle"); }
      catch { setDraftStatus("failed"); }
      const nextId = crypto.randomUUID();
      locationRequest.current = null;
      draftRef.current = { techId, fiscalMonth: fiscalMonthKey(), submissionId: nextId, redoSourceId: null, redoChanged: false, jobNumber: "", screenshot: null, photos: [], location: null, updatedAt: Date.now() };
      setScreenshotReadingMessage(""); setSubmitted(true); setJobNumber(""); setScreenshot(null); setPhotos([]); setLocation(null); setLocationChecking(false); setSubmissionId(nextId);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not submit this QC.";
      setError(cause instanceof UploadFailure && cause.retryable ? `${message} Your unfinished QC is saved on this phone. Check your connection and tap Submit QC for approval again.` : message);
    }
    finally { setBusy(false); setUploadProgress(null); }
  }

  if (!draftReady) return <main className="capture-shell qc-dark-shell"><CompanyAccessBanner/><div className="camera-app qc-form"><p role="status">Checking for your unfinished QC…</p></div></main>;

  return <main className={`capture-shell qc-dark-shell qc-reference${cameraOn ? " qc-camera-active" : ""}`}><CompanyAccessBanner/>
    <div className="camera-app qc-form">
      <header className="camera-header qc-reference-header qc-menu-header">
        <div><span className="kicker">TQA AUTOMATIC UPLOAD</span><h1>New QC submission</h1><small className="qc-menu-identity">Tech {techId}</small></div>
        <button type="button" className="qc-sign-out" aria-label="Sign out" title="Sign out" disabled={busy || taking || processingScreenshot || logoutBusy} onClick={() => logoutDialog.current?.showModal()}><LogOut size={22} aria-hidden="true"/></button>
        <div className="qc-header-actions qc-menu-actions">
          <TechnicianMenu techId={techId} counts={qcCounts} disabled={busy || taking || processingScreenshot || logoutBusy} onNavigate={navigateToQcPage}/>
          <button type="button" className="button light qc-start-new" disabled={busy || taking || processingScreenshot || logoutBusy} onClick={() => { setResetError(""); setResetConfirmation(true); }}><RotateCcw size={18}/>Start new QC</button>
        </div>
      </header>
      <dialog ref={logoutDialog} className="qc-reset-dialog" aria-labelledby="qc-sign-out-title" aria-describedby="qc-sign-out-description">
        <div className="qc-reset-icon" aria-hidden="true"><LogOut size={24}/></div>
        <h2 id="qc-sign-out-title">Sign out?</h2>
        <p id="qc-sign-out-description">You’ll need to sign in again to access your QCs.</p>
        <div className="qc-reset-actions">
          <button type="button" className="button light" autoFocus onClick={() => logoutDialog.current?.close()}>Cancel</button>
          <button type="button" className="button dark" onClick={() => { logoutDialog.current?.close(); void logOut(); }}>Sign out</button>
        </div>
      </dialog>
      <dialog ref={resetDialog} className="qc-reset-dialog" aria-labelledby="qc-reset-title" aria-describedby="qc-reset-description" onCancel={(event) => { event.preventDefault(); if (!clearingDraft.current) setResetConfirmation(false); }}>
        <div className="qc-reset-icon" aria-hidden="true"><RotateCcw size={24}/></div>
        <h2 id="qc-reset-title">Start a new QC?</h2>
        <p id="qc-reset-description">Your current photos, screenshot and job number will be cleared.</p>
        <small>Submitted QCs stay in your history.</small>
        {resetError && <p className="form-error" role="alert">{resetError}</p>}
        <div className="qc-reset-actions">
          <button ref={resetCancel} type="button" className="button light" disabled={busy} onClick={() => setResetConfirmation(false)}>Cancel</button>
          <button type="button" className="button dark" disabled={busy} onClick={() => void startNewQc()}>{busy ? "Clearing…" : "Start new QC"}</button>
        </div>
      </dialog>
      {resetMessage && <p className="qc-reset-status" role="status">{resetMessage}</p>}
      {logoutError && <p className="form-error" role="alert">{logoutError}</p>}
      <MonthlyGoalProgress approved={approvedQcs} goal={monthlyGoal} due={deadline ? deadline.date.toLocaleDateString(undefined, { month: "long", day: "numeric" }) : "on the 21st"} error={!validTechId ? "Sign in again to see QCs remaining" : progressError ? "Approved QC progress is unavailable. Try again shortly." : undefined} onOpen={()=>void navigateToQcPage('/profile?view=all')} disabled={busy || taking || processingScreenshot || logoutBusy || cameraOn}/>
      {submitted ? <div className="qc-success" role="status"><Check size={34}/><h2>Sent for review</h2><p>Your QC was submitted for approval.</p><button className="button dark" onClick={() => setSubmitted(false)}>Start another QC</button></div> : <>
        <div className="qc-step-timeline">
        <section className="qc-step qc-live-step">
          <div className="qc-step-marker"><span>1</span></div><div className="qc-step-card qc-whole-card-action"><button type="button" className="qc-card-hit-target" aria-label="Open live camera from photo card" disabled={busy || taking || processingScreenshot || logoutBusy || cameraOn || photos.length >= maxPhotos} onClick={()=>void startCamera()}/><div className="qc-step-heading"><h2><span className="qc-compact-step-number">1</span>Live QC photos</h2><p>Take the required live photos.</p></div>
          <button type="button" className="viewfinder qc-viewfinder is-off qc-camera-entry" onClick={() => void startCamera()} disabled={busy || processingScreenshot || photos.length >= maxPhotos} aria-label={photos.length >= maxPhotos ? `Maximum of ${maxPhotos} live photos reached` : "Open live camera"}><span className="camera-placeholder"><Camera size={32}/><span>{photos.length >= maxPhotos ? `${maxPhotos} photos ready. Remove one to retake.` : correctionMode ? "Take the corrected-area photos needed for this follow-up" : "Tap to take live photos"}</span></span></button>
          {(screenshot || photos.length > 0) && <div className="qc-photo-grid qc-photo-gallery" data-photo-gallery>{screenshot && <div className="qc-photo qc-screenshot-photo"><ImagePreview blob={screenshot} alt="Account screenshot"/><span>Account</span></div>}{photos.map((photo, index) => <div className="qc-photo" key={index}><ImagePreview blob={photo} alt={`Live QC photo ${index + 1}`}/><button type="button" className="qc-remove-photo" aria-label={`Remove photo ${index + 1}`} disabled={busy || taking || processingScreenshot} onClick={() => removePhoto(index)}><Trash2 size={16}/></button><span>{index + 1}</span></div>)}</div>}
          {(photos.length > 0 || locationChecking) && <div className={`qc-location-capture ${location?.status ?? "checking"}`} role="status"><MapPin size={15}/><span>{locationChecking ? "Checking location…" : location?.status === "verified" ? `Location captured · ±${Math.round(location.accuracy)} m` : "Location unavailable"}</span>{location?.status === "unavailable" && !locationChecking && <button type="button" disabled={busy || taking} onClick={() => void captureQcLocation(true)}>Retry</button>}</div>}
          </div></section>
        {!inspectionCorrection && <section className="qc-step qc-setup-step qc-screenshot-step"><div className="qc-step-marker"><span>2</span></div><div className="qc-step-card qc-whole-card-action"><button type="button" className="qc-card-hit-target" aria-label="Choose account screenshot from screenshot card" disabled={busy || taking || processingScreenshot || logoutBusy || cameraOn} onClick={()=>screenshotInput.current?.click()}/><div className="qc-step-heading"><h2><span className="qc-compact-step-number">2</span>Account screenshot</h2><p>The job number will be read automatically.</p></div><label className="qc-file-picker qc-screenshot-button"><ImagePlus size={25}/><span>{processingScreenshot ? screenshotReading > 0 ? `Reading job number ${screenshotReading}%` : "Starting job-number scan…" : screenshot ? "Replace screenshot" : "Upload screenshot"}</span><input ref={screenshotInput} type="file" accept="image/*" aria-label="Account screenshot from phone" disabled={busy || taking || processingScreenshot} onChange={(event) => { void chooseScreenshot(event.target.files?.[0]); event.target.value = ""; }} /></label>{screenshotReadingMessage && <p className={`qc-ocr-status${processingScreenshot ? " is-reading" : ""}`} role="status">{screenshotReadingMessage}</p>}</div></section>}
        <section className="qc-step qc-setup-step"><div className="qc-step-marker"><span>3</span></div><div className="qc-step-card"><div className="qc-step-heading"><h2><span className="qc-compact-step-number">3</span>Job number</h2><p>{inspectionCorrection ? `Supervisor inspection · ${draftRef.current?.accountNumber ? "Account " + draftRef.current.accountNumber : draftRef.current?.address}. Job number is optional.` : "Check the scanned number or enter up to 6 digits."}</p></div><div className="qc-job-field"><span aria-hidden="true">#</span><input className="qc-tech-id" aria-label="Job number" placeholder="Enter job number" autoComplete="off" inputMode="numeric" pattern="[0-9]*" value={jobNumber} maxLength={6} disabled={busy || taking || processingScreenshot} onChange={(event) => changeJobNumber(event.target.value)} onBlur={saveJobNumberNow} /></div></div></section>
        </div>
        <div className={`qc-fullscreen-camera${cameraOn ? " active" : ""}`} role={cameraOn ? "dialog" : undefined} aria-modal={cameraOn ? "true" : undefined} aria-label="Live QC camera" aria-hidden={!cameraOn} onTouchStart={(event) => beginPinch(event.touches)} onTouchMove={(event) => movePinch(event.touches)} onTouchEnd={(event) => { if (pinch.current) pinchCooldownUntil.current = Date.now() + 350; if (event.touches.length < 2) pinch.current = null; }} onTouchCancel={() => { pinch.current = null; }}>
          <video ref={video} autoPlay muted playsInline className={`qc-fullscreen-video${cameraReady ? " is-ready" : ""}`} aria-label="Live camera preview" style={{ transform: `scale(${cameraZoom})` }} />
          {cameraOn && !cameraReady && <div className="qc-camera-loading" role="status"><Camera size={32} aria-hidden="true"/><span>Opening camera…</span></div>}
          {flash > 0 && <div key={flash} className="camera-shutter-flash" aria-hidden="true"/>}
          {captured && <div className="qc-capture-fly" key={captured.number}><ImagePreview blob={captured.blob} alt="Just captured QC photo" interactive={false}/></div>}
          {torchSupported && <button type="button" className={`qc-camera-torch${torchOn ? " is-on" : ""}`} onClick={() => void toggleTorch()} disabled={!cameraReady || torchBusy || taking} aria-pressed={torchOn} aria-label={torchOn ? "Turn flashlight off" : "Turn flashlight on"}>{torchOn ? <Flashlight size={19}/> : <FlashlightOff size={19}/>}<span>{torchBusy ? "Switching…" : torchOn ? "Flashlight on" : "Flashlight off"}</span></button>}
          <button type="button" className="qc-camera-close" onClick={() => { if (Date.now() >= pinchCooldownUntil.current) stopCamera(); }} disabled={taking} aria-label="Close camera"><X size={27}/></button>
          {error && cameraOn && <p className="qc-camera-error" role="alert">{error}</p>}
          <div className="qc-camera-bottom">
            <output className="qc-camera-zoom-value" aria-label={`Camera zoom ${cameraZoom.toFixed(1)} times`}>{cameraZoom.toFixed(1)}×</output>
            <div className="qc-camera-controls"><div className="qc-camera-last-photo" aria-label={photos.length ? `Latest photo, ${photos.length} taken` : "No photos yet"}>{photos.length > 0 && <ImagePreview blob={photos[photos.length - 1]} alt="Latest photo" interactive={false}/>}</div><button type="button" className="qc-camera-shutter" onClick={() => void takePhoto()} disabled={!cameraReady || taking || torchBusy || busy || processingScreenshot || photos.length >= maxPhotos} aria-label={taking ? "Capturing photo" : "Take live QC photo"}/><span className="qc-camera-photo-count" aria-live="polite">{photos.length}/{maxPhotos}</span></div>
          </div>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        {submitHint && <p id="qc-submit-hint" className="qc-submit-hint" role="status">{submitHint}</p>}
        <button aria-describedby={submitHint ? "qc-submit-hint" : undefined} className="button dark qc-submit" onClick={submit} disabled={!ready || busy || taking || processingScreenshot || cameraOn}><Send size={18}/>{busy ? "Submitting…" : "Submit QC for approval"}</button>
        {uploadProgress !== null && <div className="qc-upload-progress" role="status"><div><strong>{uploadLabel}</strong><span>{uploadProgress}%</span></div><progress max={100} value={uploadProgress} aria-label="QC picture upload progress" /></div>}
        <p className="camera-note camera-note-desktop">The account screenshot is the only saved image selected from your phone. QC photos use the live camera. Pictures are optimized for clear details and quick upload. An unfinished QC stays in this browser until you submit it.</p>
        <QcRequirements monthlyGoal={monthlyGoal} />
      </>}
    </div>
  </main>;
}
