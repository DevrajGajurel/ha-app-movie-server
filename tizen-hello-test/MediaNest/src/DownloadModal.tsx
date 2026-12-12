import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  getDownloadOptions,
  startDownload,
  getJobs,
  type DownloadOption,
  type DownloadJob,
  type SeasonInfo,
} from "./api";

// Mirrors the dashboard's own parseSeasonHint (public/index.html) - a
// season range like "S1-S3" covering one file has no single correct
// season folder, so only an unambiguous single-season match is used.
function parseSeasonHint(text: string): { from: number; to: number } | null {
  const range = text.match(/S(\d{1,2})\s*-\s*S(\d{1,2})/i);
  if (range) return { from: Number.parseInt(range[1], 10), to: Number.parseInt(range[2], 10) };
  const single = text.match(/S(\d{1,2})/i);
  if (single) {
    const n = Number.parseInt(single[1], 10);
    return { from: n, to: n };
  }
  return null;
}

interface DownloadModalProps {
  pageUrl: string;
  movieTitle: string;
  // The raw scraped listing title (e.g. "Breaking Bad S05 (2012)..."),
  // distinct from movieTitle which prefers TMDB's clean title - only used
  // to guess a main-source TV listing's season when nothing more precise
  // (initialEpisode, from Detail's own episode grid) is available.
  scrapedTitle?: string;
  tmdbId: string | null;
  mediaType: "movie" | "tv";
  seasons?: SeasonInfo[];
  // Which episode the Detail page's episode grid was on when this opened -
  // used to pick the season folder the download lands in.
  initialEpisode?: { seasonNumber: number; episodeNumber: number } | null;
  onClose: () => void;
  onDownloadStarted: () => void;
}

type Stage =
  | { kind: "loading" }
  | { kind: "quality"; options: DownloadOption[] }
  // part: which "Part-01"/"Part-02"/... batch the picked quality option
  // belonged to, if any - carried through so pickDirect can tag the actual
  // download with it (the file-host options here have no part of their own).
  | { kind: "direct"; options: DownloadOption[]; parentLabel: string; part?: string | null }
  | { kind: "error"; message: string };

export function DownloadModal({
  pageUrl,
  movieTitle,
  scrapedTitle,
  tmdbId,
  mediaType,
  seasons,
  initialEpisode = null,
  onClose,
  onDownloadStarted,
}: DownloadModalProps) {
  const isTv = mediaType === "tv" && Boolean(seasons && seasons.length);

  // initialEpisode (set when opened from Detail's episode grid) reflects
  // the season the user actually navigated to there via TMDB-driven season
  // pills, which is authoritative over whatever season a scraped listing's
  // own title happens to mention - falls back to guessing from the raw
  // scraped title only when opened via the plain "Download" action
  // instead. A range like "S1-S3" covering one file has no single correct
  // season folder, so it's left untagged rather than guessed at.
  const mainSourceSeason = useMemo(() => {
    if (isTv) {
      if (initialEpisode) return initialEpisode.seasonNumber;
      const hint = parseSeasonHint(scrapedTitle || "");
      if (hint && hint.from === hint.to) return hint.from;
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- Movie flow state (unused when isTv) ----
  const [stage, setStage] = useState<Stage>({ kind: "loading" });
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [jobStatus, setJobStatus] = useState<Record<string, string>>({});
  const pollTimer = useRef<number | null>(null);

  useEffect(() => {
    getDownloadOptions(pageUrl)
      .then((data) => setStage(data.options.length ? { kind: "quality", options: data.options } : { kind: "error", message: "No download links found on this page." }))
      .catch((err) => setStage({ kind: "error", message: err.message }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageUrl]);

  useEffect(() => {
    return () => {
      if (pollTimer.current) window.clearInterval(pollTimer.current);
    };
  }, []);

  function pickQuality(option: DownloadOption) {
    setStage({ kind: "loading" });
    getDownloadOptions(option.href, "direct")
      .then((data) =>
        setStage(
          data.options.length
            ? { kind: "direct", options: data.options, parentLabel: option.label, part: option.part ?? null }
            : { kind: "error", message: "No direct download links found." }
        )
      )
      .catch((err) => setStage({ kind: "error", message: err.message }));
    setFocusedIndex(0);
  }

  function pickDirect(option: DownloadOption) {
    setJobStatus((prev) => ({ ...prev, [option.href]: "Starting…" }));
    startDownload({
      url: option.href,
      label: option.label,
      movieTitle,
      tmdbId,
      season: mainSourceSeason ?? undefined,
      part: (stage.kind === "direct" ? stage.part : null) ?? undefined,
    })
      .then((job) => {
        setJobStatus((prev) => ({ ...prev, [option.href]: "Queued…" }));
        pollJob(job.id, (status) => setJobStatus((prev) => ({ ...prev, [option.href]: status })));
        onDownloadStarted();
      })
      .catch((err) => setJobStatus((prev) => ({ ...prev, [option.href]: "Failed: " + err.message })));
  }

  function pollJob(jobId: number, onUpdate: (status: string) => void) {
    if (pollTimer.current) window.clearInterval(pollTimer.current);
    pollTimer.current = window.setInterval(async () => {
      const jobs = await getJobs();
      const job = jobs.find((j: DownloadJob) => j.id === jobId);
      if (!job) return;
      if (job.status === "completed") {
        onUpdate("Saved");
        if (pollTimer.current) window.clearInterval(pollTimer.current);
      } else if (job.status === "failed") {
        onUpdate("Failed: " + (job.error || "unknown error"));
        if (pollTimer.current) window.clearInterval(pollTimer.current);
      } else if (job.totalBytes > 0) {
        onUpdate(`Downloading… ${Math.round((job.receivedBytes / job.totalBytes) * 100)}%`);
      } else {
        onUpdate("Downloading…");
      }
    }, 1500);
  }

  const options = stage.kind === "quality" ? stage.options : stage.kind === "direct" ? stage.options : [];

  // ---- Keyboard nav ----
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.keyCode === 10009 || e.keyCode === 27) {
        if (stage.kind === "direct") {
          setStage({ kind: "loading" });
          getDownloadOptions(pageUrl).then((data) => setStage({ kind: "quality", options: data.options }));
          setFocusedIndex(0);
        } else {
          onClose();
        }
        return;
      }
      if (!options.length) return;
      if (e.keyCode === 40) setFocusedIndex((i) => Math.min(options.length - 1, i + 1));
      else if (e.keyCode === 38) setFocusedIndex((i) => Math.max(0, i - 1));
      else if (e.keyCode === 13) {
        const option = options[focusedIndex];
        if (!option) return;
        if (stage.kind === "quality") pickQuality(option);
        else pickDirect(option);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, focusedIndex, options.length, pageUrl]);

  // Some seasons are split into "Part-01 (Ep.01-06)"/"Part-02"/... batches
  // rather than one file per quality tier (see findPartLabel in main.js) -
  // the backend already groups options by part in page order, so this just
  // watches for the part value changing between consecutive options to
  // know where to insert a header.
  let lastPart: string | null | undefined;

  return (
    <div className="download-popup-backdrop">
      <div className="download-popup" role="dialog" aria-labelledby="download-popup-title">
        <h2 id="download-popup-title" className="download-popup-title">{movieTitle}</h2>
        {stage.kind === "loading" && <p className="download-popup-hint">Loading…</p>}
        {stage.kind === "error" && <p className="download-popup-hint">{stage.message}</p>}
        {(stage.kind === "quality" || stage.kind === "direct") && (
          <ul className="download-popup-list">
            {stage.kind === "direct" && <p className="download-popup-hint">{stage.parentLabel}</p>}
            {options.flatMap((option, i) => {
              const nodes: ReactNode[] = [];
              if (option.part && option.part !== lastPart) {
                nodes.push(
                  <li key={`part-${option.part}`} className="download-popup-part-header">
                    {option.part}
                  </li>
                );
              }
              lastPart = option.part ?? null;
              nodes.push(
                <li key={option.href} className={"download-popup-option" + (i === focusedIndex ? " focused" : "")}>
                  {option.label}
                  {jobStatus[option.href] ? <span className="download-popup-status"> — {jobStatus[option.href]}</span> : null}
                </li>
              );
              return nodes;
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
