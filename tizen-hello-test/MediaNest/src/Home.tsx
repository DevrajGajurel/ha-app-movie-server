import { useEffect, useMemo, useState } from "react";
import {
  getAllMovies,
  getDownloadedMovies,
  getContinueWatching,
  progressItemToMovie,
  getLibraryMovies,
  getMoviePageLink,
  getTmdbById,
  isDownloaded,
  type Movie,
  type DownloadedMovie,
  type ProgressItem,
  type TmdbInfo,
} from "./api";
import { Sidebar, SIDEBAR_ITEMS, SIDEBAR_VIEWS, type SidebarView } from "./Sidebar";
import { Hero } from "./Hero";
import { Row } from "./Row";
import { Detail } from "./Detail";
import { DownloadModal } from "./DownloadModal";
import { Search } from "./Search";
import { Downloads } from "./Downloads";
import { Library } from "./Library";
import { ExitConfirm } from "./ExitConfirm";

type View = SidebarView;

interface HomeProps {
  onPlay: (movie: Movie, fileToken?: string, startAtSeconds?: number) => void;
  // True while Player is showing on top - Home stays mounted underneath
  // (see App.tsx) rather than unmounting, so its own keydown handling and
  // the hero rotation timer must stand down instead of running alongside
  // the player's.
  suspended?: boolean;
}

interface RowDef {
  title: string;
  movies: Movie[];
  ranked?: boolean;
  badge?: string;
}

const HERO_ROTATE_MS = 8000;

// A TMDB id only identifies a title together with its media type - the
// movie and TV namespaces are numbered independently.
function tmdbCacheKey(movie: Movie): string | null {
  const id = movie.tmdb?.tmdbId;
  if (id == null) return null;
  return `${movie.tmdb?.type === "tv" ? "tv" : "movie"}:${id}`;
}

export function Home({ onPlay, suspended }: HomeProps) {
  const [movies, setMovies] = useState<Movie[]>([]);
  const [downloaded, setDownloaded] = useState<DownloadedMovie[]>([]);
  const [continueWatchingItems, setContinueWatchingItems] = useState<ProgressItem[]>([]);
  const [status, setStatus] = useState("Loading your library…");
  const [heroIndex, setHeroIndex] = useState(0);

  const [view, setView] = useState<View>("browse");
  const [sidebarFocused, setSidebarFocused] = useState(false);
  const [sidebarIndex, setSidebarIndex] = useState(0);
  const [rowIndex, setRowIndex] = useState(-1); // -1 = hero
  const [itemIndex, setItemIndex] = useState(0);

  const [openDetail, setOpenDetail] = useState<Movie | null>(null);
  const [openDownload, setOpenDownload] = useState<Movie | null>(null);
  const [openDownloadEpisode, setOpenDownloadEpisode] = useState<{ seasonNumber: number; episodeNumber: number } | null>(
    null
  );
  const [showExitConfirm, setShowExitConfirm] = useState(false);

  useEffect(() => {
    Promise.all([getAllMovies(), getDownloadedMovies(), getContinueWatching()])
      .then(([m, d, progress]) => {
        setMovies(m);
        setDownloaded(d);
        setStatus(m.length ? "" : "No movies found.");
        setContinueWatchingItems(progress);
      })
      .catch((err) => setStatus("Failed to load library: " + err.message));
  }, []);

  const heroMovies = useMemo(() => {
    return [...movies]
      .filter((m) => m.tmdb?.backdrop)
      .sort((a, b) => (b.tmdb?.rating || 0) - (a.tmdb?.rating || 0))
      .slice(0, 5);
  }, [movies]);

  // Cycles the hero spotlight automatically, same idea as HelloTV's hero
  // rotation - paused while a modal is open, and while Player is showing
  // (Home stays mounted, just hidden, during playback - see App.tsx - so
  // this timer would otherwise keep ticking uselessly in the background).
  useEffect(() => {
    if (heroMovies.length <= 1 || openDetail || openDownload || suspended) return;
    const timer = window.setInterval(() => setHeroIndex((i) => (i + 1) % heroMovies.length), HERO_ROTATE_MS);
    return () => window.clearInterval(timer);
  }, [heroMovies.length, openDetail, openDownload, suspended]);

  // Scrolling back up to the hero has nothing to trigger it otherwise:
  // Row.tsx only scrolls the page when ITS OWN row becomes focused, and the
  // hero isn't a Row - so without this, moving Up from row 0 all the way
  // back to the hero (rowIndex -1) left the page still scrolled down at
  // whatever row you came from, with no way back to the top.
  useEffect(() => {
    if (rowIndex === -1) document.getElementById("root")?.scrollTo({ top: 0, behavior: "smooth" });
  }, [rowIndex]);

  const [tmdbById, setTmdbById] = useState<Map<string, TmdbInfo>>(new Map());
  const rawLibraryMovies = useMemo(() => getLibraryMovies(downloaded, movies), [downloaded, movies]);
  const rawContinueWatchingMovies = useMemo(
    () => continueWatchingItems.map((item) => progressItemToMovie(item, movies)),
    [continueWatchingItems, movies]
  );

  // rawLibraryMovies/rawContinueWatchingMovies only have poster/backdrop art
  // for entries that also matched something in the currently cached listing
  // pages (matchMovieForDownload/matchMovieForProgress) - anything watched a
  // while ago and since rotated off those pages comes back as a posterless
  // stub instead. Fetch those directly by tmdbId (a couple at a time, not
  // all at once) and splice the result back in once it lands - shared
  // between both lists so the same title showing up in both doesn't fetch
  // twice.
  //
  // Keyed by type AND id, never id alone: TMDB numbers movies and TV shows
  // in separate namespaces, so the same id means two unrelated titles
  // (confirmed: 94997 is both House of the Dragon and a 1982 film). Keying
  // by id alone let a movie-typed entry's result land on a TV entry with
  // the same number and render it as the wrong title entirely.
  useEffect(() => {
    const missing = [...rawLibraryMovies, ...rawContinueWatchingMovies].filter(
      (m) => m.tmdb?.tmdbId && !m.tmdb.poster && !tmdbById.has(tmdbCacheKey(m)!)
    );
    if (!missing.length) return;

    let cancelled = false;
    const CONCURRENCY = 3;

    (async () => {
      for (let i = 0; i < missing.length; i += CONCURRENCY) {
        if (cancelled) return;
        const batch = missing.slice(i, i + CONCURRENCY);
        const results = await Promise.all(
          batch.map((m) =>
            getTmdbById(String(m.tmdb!.tmdbId), m.tmdb!.type).then((info) => [tmdbCacheKey(m)!, info] as const)
          )
        );
        if (cancelled) return;
        setTmdbById((prev) => {
          const next = new Map(prev);
          for (const [key, info] of results) {
            if (info) next.set(key, info);
          }
          return next;
        });
      }
    })();

    return () => {
      cancelled = true;
    };
    // Only re-run when the missing set actually changes shape, not on every
    // tmdbById update this effect itself causes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawLibraryMovies, rawContinueWatchingMovies]);

  const libraryMovies = useMemo(() => {
    if (!tmdbById.size) return rawLibraryMovies;
    return rawLibraryMovies.map((m) => {
      const key = tmdbCacheKey(m);
      const fetched = key ? tmdbById.get(key) : undefined;
      return fetched ? { ...m, tmdb: fetched } : m;
    });
  }, [rawLibraryMovies, tmdbById]);

  const continueWatchingMovies = useMemo(() => {
    if (!tmdbById.size) return rawContinueWatchingMovies;
    return rawContinueWatchingMovies.map((m) => {
      const key = tmdbCacheKey(m);
      const fetched = key ? tmdbById.get(key) : undefined;
      return fetched ? { ...m, tmdb: fetched } : m;
    });
  }, [rawContinueWatchingMovies, tmdbById]);

  const continueWatchingPercent = useMemo(() => {
    const percentByLink = new Map<string, number>();
    continueWatchingItems.forEach((item, i) => {
      const movie = continueWatchingMovies[i];
      if (movie) percentByLink.set(movie.link, item.percent);
    });
    return percentByLink;
  }, [continueWatchingItems, continueWatchingMovies]);

  const rows: RowDef[] = useMemo(() => {
    if (!movies.length) return [];
    const byRating = [...movies]
      .filter((m) => m.tmdb?.type !== "tv")
      .sort((a, b) => (b.tmdb?.rating || 0) - (a.tmdb?.rating || 0));
    const recentlyAdded = [...movies].sort((a, b) => (b.sourceOrder ?? 0) - (a.sourceOrder ?? 0)).slice(0, 20);

    const tvSeriesRow: RowDef[] = (() => {
      const tvShows = movies
        .filter((m) => m.tmdb?.type === "tv")
        .sort((a, b) => (b.tmdb?.rating || 0) - (a.tmdb?.rating || 0))
        .slice(0, 20);
      return tvShows.length ? [{ title: "TV Series", movies: tvShows }] : [];
    })();

    const genreCounts = new Map<string, number>();
    for (const m of movies) {
      for (const g of m.tmdb?.genres || []) genreCounts.set(g, (genreCounts.get(g) || 0) + 1);
    }
    const topGenres = [...genreCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([g]) => g);

    const genreRows: RowDef[] = topGenres.map((genre) => ({
      title: genre,
      movies: movies.filter((m) => m.tmdb?.genres?.includes(genre)).slice(0, 20),
    }));

    const continueWatchingRow: RowDef[] = continueWatchingMovies.length
      ? [{ title: "Continue Watching", movies: continueWatchingMovies }]
      : [];

    // libraryMovies is already every downloaded title, most-recently-
    // downloaded first, resolved against the catalog OR (when the catalog's
    // scraped page range doesn't currently include it - e.g. an
    // already-aired series that's scrolled off the source site's listing,
    // see the "House of the Dragon missing from Recently Downloaded"
    // report) a TMDB-by-id lookup instead. Reusing it here means this row
    // can't silently drop a title just because the catalog page range
    // doesn't happen to have it right now, which the previous
    // matchMovieForDownload-based computation did (it returned undefined
    // for an unmatched title and filtered it straight out).
    const recentlyDownloadedRow: RowDef[] = libraryMovies.length
      ? [{ title: "Recently Downloaded", movies: libraryMovies }]
      : [];

    return [
      ...continueWatchingRow,
      { title: "Top 10 Movies", movies: byRating.slice(0, 10), ranked: true },
      ...tvSeriesRow,
      ...recentlyDownloadedRow,
      { title: "Recently Added", movies: recentlyAdded, badge: "NEW" },
      ...genreRows,
    ];
  }, [movies, downloaded, continueWatchingMovies, libraryMovies]);

  const currentHeroMovie = heroMovies[heroIndex] || null;

  function moveRow(delta: number) {
    const newRowIndex = Math.max(-1, Math.min(rows.length - 1, rowIndex + delta));
    setRowIndex(newRowIndex);
    setItemIndex((prev) => {
      if (newRowIndex === -1) return 0;
      const len = rows[newRowIndex]?.movies.length || 1;
      return Math.min(prev, len - 1);
    });
  }

  function moveItem(delta: number) {
    if (rowIndex === -1) return; // hero has no left/right item navigation
    const len = rows[rowIndex]?.movies.length || 0;
    setItemIndex((prev) => Math.max(0, Math.min(len - 1, prev + delta)));
  }

  function openMovie(movie: Movie) {
    setOpenDetail(movie);
  }

  function handlePlayFromDetail(movie: Movie, fileToken?: string, startAtSeconds?: number) {
    // Detail stays open (just hidden along with the rest of Home while
    // Player is showing - see App.tsx) instead of closing here, so Back
    // from the player returns to this same Detail page rather than Home's
    // browse view.
    onPlay(movie, fileToken, startAtSeconds);
  }

  function handleDownloadFromDetail(movie: Movie, episode?: { seasonNumber: number; episodeNumber: number }) {
    // Detail stays open behind the download popup (its dimmed backdrop is
    // meant to show whatever opened it) instead of closing back to Home.
    setOpenDownload(movie);
    setOpenDownloadEpisode(episode || null);
  }

  useEffect(() => {
    if (openDetail || openDownload || showExitConfirm || suspended) return; // those handle their own keys
    function onKeyDown(e: KeyboardEvent) {
      if (e.keyCode === 10009 || e.keyCode === 27) {
        // Back: leave search/library/downloads back to the browse screen. On the
        // browse screen itself there's nothing left to "close" at this
        // level, so ask before quitting instead - an accidental extra Back
        // press shouldn't kick the user out of the app.
        if (view !== "browse") {
          setView("browse");
        } else {
          setShowExitConfirm(true);
        }
        return;
      }

      if (sidebarFocused) {
        switch (e.keyCode) {
          case 39: // Right - leave the sidebar back into whatever's on screen
            setSidebarFocused(false);
            break;
          case 38:
            setSidebarIndex((i) => Math.max(0, i - 1));
            break;
          case 40:
            setSidebarIndex((i) => Math.min(SIDEBAR_ITEMS.length - 1, i + 1));
            break;
          case 13:
            {
              const next = SIDEBAR_VIEWS[sidebarIndex] || "browse";
              setView(next);
              setSidebarFocused(false);
            }
            break;
        }
        return;
      }

      if (view !== "browse") return;

      switch (e.keyCode) {
        case 37: // Left
          if (itemIndex === 0) setSidebarFocused(true);
          else moveItem(-1);
          break;
        case 39: // Right
          moveItem(1);
          break;
        case 38: // Up
          moveRow(-1);
          break;
        case 40: // Down
          moveRow(1);
          break;
        case 13: // Enter
          if (rowIndex === -1) {
            if (currentHeroMovie) onPlay(currentHeroMovie);
          } else {
            const movie = rows[rowIndex]?.movies[itemIndex];
            if (movie) openMovie(movie);
          }
          break;
        // Dedicated remote Play/Pause buttons: jump straight into playback
        // from whichever poster is focused, skipping the Detail screen -
        // but only when the title is actually downloaded, since there's
        // nothing to play otherwise.
        case 415: // MediaPlay
        case 19: // MediaPause
        case 10252: // MediaPlayPause
          {
            const focusedMovie = rowIndex === -1 ? currentHeroMovie : rows[rowIndex]?.movies[itemIndex];
            if (focusedMovie && isDownloaded(focusedMovie, downloaded)) onPlay(focusedMovie);
          }
          break;
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, sidebarFocused, sidebarIndex, rowIndex, itemIndex, rows, currentHeroMovie, downloaded, openDetail, openDownload, showExitConfirm, suspended]);

  function selectSidebar(index: number) {
    setSidebarIndex(index);
    setSidebarFocused(false);
    setView(SIDEBAR_VIEWS[index] || "browse");
  }

  return (
    <div>
      <Sidebar activeIndex={sidebarIndex} focusedIndex={sidebarFocused ? sidebarIndex : null} onSelect={selectSidebar} />
      {view === "browse" && (
        <>
          <Hero
            movie={currentHeroMovie}
            focused={!sidebarFocused && rowIndex === -1}
            dotsCount={heroMovies.length}
            activeDot={heroIndex}
            onPlay={() => currentHeroMovie && onPlay(currentHeroMovie)}
          />
          {status && <p className="status">{status}</p>}
          <div className="rows">
            {rows.map((row, ri) => (
              <Row
                key={row.title}
                title={row.title}
                movies={row.movies}
                ranked={row.ranked}
                badge={row.badge}
                progressFor={(movie) => continueWatchingPercent.get(movie.link)}
                downloadedFor={(movie) => isDownloaded(movie, downloaded)}
                focusedIndex={!sidebarFocused && rowIndex === ri ? itemIndex : null}
                onSelect={(movie) => openMovie(movie)}
              />
            ))}
          </div>
        </>
      )}
      {view === "search" && (
        <Search
          movies={movies}
          active={!sidebarFocused && !openDetail && !openDownload && !showExitConfirm && !suspended}
          onSelect={openMovie}
          progressFor={(movie) => continueWatchingPercent.get(movie.link)}
          downloadedFor={(movie) => isDownloaded(movie, downloaded)}
        />
      )}
      {view === "library" && (
        <Library
          movies={libraryMovies}
          active={!sidebarFocused && !openDetail && !openDownload && !showExitConfirm && !suspended}
          onSelect={openMovie}
          onPlay={onPlay}
          onLeaveToSidebar={() => setSidebarFocused(true)}
          progressFor={(movie) => continueWatchingPercent.get(movie.link)}
        />
      )}
      {view === "downloads" && (
        <Downloads
          active={!sidebarFocused && !openDetail && !openDownload && !showExitConfirm && !suspended}
          onLeaveToSidebar={() => setSidebarFocused(true)}
        />
      )}
      {openDetail && (
        <Detail
          key={openDetail.link}
          movie={openDetail}
          downloaded={isDownloaded(openDetail, downloaded)}
          onPlay={(fileToken, startAtSeconds) => handlePlayFromDetail(openDetail, fileToken, startAtSeconds)}
          onDownload={(episode) => handleDownloadFromDetail(openDetail, episode)}
          onDeleted={() => {
            setOpenDetail(null);
            // Continue Watching has to be refetched too, not just the library:
            // the deleted title's progress entry is what puts it in that row,
            // and a stale row still offers Play for a file that is now gone.
            getDownloadedMovies().then(setDownloaded);
            getContinueWatching().then(setContinueWatchingItems);
          }}
          onClose={() => setOpenDetail(null)}
          paused={!!openDownload || !!suspended}
        />
      )}
      {openDownload && (
        <DownloadModal
          pageUrl={getMoviePageLink(openDownload)}
          movieTitle={openDownload.tmdb?.tmdbTitle || openDownload.title}
          scrapedTitle={openDownload.title}
          tmdbId={openDownload.tmdb?.tmdbId ? String(openDownload.tmdb.tmdbId) : null}
          mediaType={openDownload.tmdb?.type === "tv" ? "tv" : "movie"}
          seasons={openDownload.tmdb?.seasons}
          initialEpisode={openDownloadEpisode}
          onClose={() => {
            setOpenDownload(null);
            setOpenDownloadEpisode(null);
          }}
          onDownloadStarted={() => getDownloadedMovies().then(setDownloaded)}
        />
      )}
      {showExitConfirm && <ExitConfirm onCancel={() => setShowExitConfirm(false)} />}
    </div>
  );
}
