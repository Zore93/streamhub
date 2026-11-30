import React, { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import api, { mediaUrl, BACKEND_URL } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { useT } from "@/contexts/LanguageContext";
import { categoryLabel } from "@/i18n";
import { Layout } from "@/layout/Layout";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Eye, Crown, Lock, Send, Trash2, Loader2, ThumbsUp, Folder, Coins, Flag, Subtitles, Users, Globe } from "lucide-react";
import { toast } from "sonner";
import VideoPlayer from "@/components/VideoPlayer";
import FramedAvatar from "@/components/FramedAvatar";
import { Progress } from "@/components/ui/progress";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Play, Pause } from "lucide-react";

export default function Watch() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { user, refresh } = useAuth();
  const { t, lang } = useT();
  const [video, setVideo] = useState(null);
  const [recs, setRecs] = useState([]);
  const [comments, setComments] = useState([]);
  const [comment, setComment] = useState("");
  const [resolution, setResolution] = useState(null);
  const [allowDownload, setAllowDownload] = useState(false);
  const [categories, setCategories] = useState([]);
  const [nextInSeries, setNextInSeries] = useState(null);

  useEffect(() => {
    api.get("/categories").then((r) => setCategories(r.data)).catch(() => {});
  }, []);
  const category = categories.find((c) => c.id === video?.category_id);

  // When this video belongs to a Shorts series OR an Anime season, look up
  // the next episode so we can auto-advance playback + show a "Next episode"
  // link in the UI.
  useEffect(() => {
    let alive = true;
    if (video?.shorts_series_id) {
      api.get(`/shorts-series/${video.shorts_series_id}`).then((r) => {
        if (!alive) return;
        const eps = r.data.episodes || [];
        const idx = eps.findIndex((e) => e.id === video.id);
        const next = idx >= 0 && idx + 1 < eps.length ? eps[idx + 1] : null;
        setNextInSeries(next);
      }).catch(() => {});
    } else if (video?.anime_season_id) {
      // Autoplay stays within the same season (a new season means new arc).
      api.get(`/anime-seasons/${video.anime_season_id}`).then((r) => {
        if (!alive) return;
        const eps = r.data.episodes || [];
        const idx = eps.findIndex((e) => e.id === video.id);
        const next = idx >= 0 && idx + 1 < eps.length ? eps[idx + 1] : null;
        setNextInSeries(next);
      }).catch(() => {});
    } else {
      setNextInSeries(null);
    }
    return () => { alive = false; };
  }, [video?.shorts_series_id, video?.anime_season_id, video?.id]);

  const goToNextEpisode = () => {
    if (!nextInSeries) return;
    // Persist "autoplay next" intent so the destination page starts playback
    // automatically once mounted (survives the React Router navigation).
    try { sessionStorage.setItem("autoplayNext", "1"); } catch { /* ignore private-mode / quota errors */ }
    navigate(`/watch/${nextInSeries.slug || nextInSeries.id}`);
  };

  // Consume the autoplay flag exactly once per navigation.
  const [autoPlayOnLoad, setAutoPlayOnLoad] = useState(false);
  useEffect(() => {
    try {
      if (sessionStorage.getItem("autoplayNext") === "1") {
        sessionStorage.removeItem("autoplayNext");
        setAutoPlayOnLoad(true);
      } else {
        setAutoPlayOnLoad(false);
      }
    } catch {
      setAutoPlayOnLoad(false);
    }
  }, [id]);

  // 5-second countdown overlay when an episode ends and there's a next one.
  const [autoplayCountdown, setAutoplayCountdown] = useState(null); // null | 5..0
  const countdownTimerRef = useRef(null);
  const clearAutoplay = () => {
    if (countdownTimerRef.current) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    setAutoplayCountdown(null);
  };
  const startAutoplay = () => {
    if (!nextInSeries) return;
    // Guard against a duplicate timer if the video re-emits `ended` (Safari).
    if (countdownTimerRef.current) return;
    setAutoplayCountdown(5);
    countdownTimerRef.current = setInterval(() => {
      setAutoplayCountdown((c) => {
        if (c == null) return null;
        if (c <= 1) {
          clearInterval(countdownTimerRef.current);
          countdownTimerRef.current = null;
          // Navigate on the next tick so React finishes this state update first.
          setTimeout(goToNextEpisode, 0);
          return 0;
        }
        return c - 1;
      });
    }, 1000);
  };
  // Reset the countdown whenever we land on a new episode.
  useEffect(() => {
    clearAutoplay();
  }, [id]);
  useEffect(() => () => clearAutoplay(), []);

  useEffect(() => {
    let alive = true;
    Promise.all([
      api.get(`/videos/${id}`),
      api.get(`/videos/${id}/recommendations?limit=15`),
      api.get(`/videos/${id}/comments`),
    ]).then(([v, rec, com]) => {
      if (!alive) return;
      setVideo(v.data);
      if (v.data.renditions?.length) {
        setResolution((cur) => cur || v.data.renditions[v.data.renditions.length - 1].resolution);
      }
      if (v.data.slug && id !== v.data.slug) {
        navigate(`/watch/${v.data.slug}`, { replace: true });
      }
      setRecs(rec.data);
      setComments(com.data);
    });
    api.post(`/videos/${id}/view`).catch(() => {});
    return () => { alive = false; };
  }, [id, navigate]);

  useEffect(() => {
    api.get("/site/player-config").then((r) => setAllowDownload(!!r.data.allow_video_download)).catch(() => {});
  }, []);

  // Real-time status updates via WebSocket (replaces HTTP polling).  Open a
  // /api/videos/{id}/status socket whenever the video isn't fully ready and
  // merge incoming `video.status` packets into local state.  When playback is
  // already possible we skip the socket entirely.
  const wsRef = useRef(null);
  useEffect(() => {
    if (!video) return;
    const hasPlayable = (video.renditions || []).length > 0;
    if (video.status === "ready" && hasPlayable) return;
    if (video.status === "failed") return;

    const base = BACKEND_URL || window.location.origin;
    const url = new URL(`/api/videos/${id}/status`, base);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    let cancelled = false;
    let reconnectTimer = null;

    const connect = () => {
      let ws;
      try { ws = new WebSocket(url.toString()); } catch { return; }
      wsRef.current = ws;
      ws.onmessage = (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          if (payload.type === "video.status" && payload.data) {
            setVideo((prev) => (prev ? { ...prev, ...payload.data } : prev));
            // Promote default resolution as soon as first rendition lands.
            const r = payload.data.renditions || [];
            if (r.length && !resolution) {
              setResolution(r[r.length - 1].resolution);
            }
          }
        } catch (_e) { /* ignore */ }
      };
      ws.onclose = () => {
        if (cancelled) return;
        reconnectTimer = setTimeout(connect, 3000);
      };
      ws.onerror = () => { try { ws.close(); } catch (_e) { /* ignore */ } };
    };
    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const ws = wsRef.current;
      if (!ws) return;
      if (ws.readyState === WebSocket.CONNECTING) {
        ws.addEventListener("open", () => { try { ws.close(); } catch (_e) { /* ignore */ } }, { once: true });
      } else {
        try { ws.close(); } catch (_e) { /* ignore */ }
      }
    };
  }, [id, video?.status, video?.renditions?.length, resolution]);

  // Polling fallback — the status WebSocket is the primary mechanism, but if
  // it drops silently (ingress glitch) OR the user lands on the page after
  // encoding already finished but with a stale cached response, we poll
  // `GET /videos/:id` every 5 s while the page still thinks the video isn't
  // playable. Stops the moment we have renditions + status=ready.
  useEffect(() => {
    if (!video) return;
    const hasPlayable = (video.renditions || []).length > 0;
    if (video.status === "ready" && hasPlayable) return;
    if (video.status === "failed") return;
    const timer = setInterval(async () => {
      try {
        const { data: fresh } = await api.get(`/videos/${id}`);
        setVideo((prev) => (prev ? { ...prev, ...fresh } : fresh));
        const r = fresh?.renditions || [];
        if (r.length && !resolution) setResolution(r[r.length - 1].resolution);
        if (fresh?.status === "ready" && r.length) clearInterval(timer);
      } catch (_e) { /* ignore */ }
    }, 5000);
    return () => clearInterval(timer);
  }, [id, video?.status, video?.renditions?.length, resolution]);

  // Locked video whose teaser is being generated on the server → poll until ready.
  useEffect(() => {
    if (!video?.locked || video.preview_url || !video.preview_pending) return;
    let tries = 0;
    const timer = setInterval(async () => {
      tries += 1;
      try {
        const { data: fresh } = await api.get(`/videos/${id}`);
        if (fresh?.preview_url || !fresh?.preview_pending || tries > 24) {
          clearInterval(timer);
          setVideo((prev) => (prev ? { ...prev, ...fresh } : fresh));
        }
      } catch (_e) { /* ignore */ }
    }, 5000);
    return () => clearInterval(timer);
  }, [id, video?.locked, video?.preview_url, video?.preview_pending]);


  const currentRendition = video?.renditions?.find((r) => r.resolution === resolution) || video?.renditions?.[0];

  // Watch party: open a dialog to pick public/private + guest name, then
  // create the room and navigate.
  const [partyDialogOpen, setPartyDialogOpen] = useState(false);
  const [partyIsPublic, setPartyIsPublic] = useState(true);
  const [partyGuestName, setPartyGuestName] = useState("");
  const [partyCreating, setPartyCreating] = useState(false);
  const openPartyDialog = () => {
    setPartyGuestName(user?.username || "");
    setPartyIsPublic(true);
    setPartyDialogOpen(true);
  };
  const createParty = async () => {
    if (!video) return;
    const guestName = (partyGuestName || "").trim() || user?.username || "Guest";
    try {
      setPartyCreating(true);
      const { data } = await api.post("/parties", {
        video_id: video.id,
        guest_name: guestName,
        is_public: partyIsPublic,
      });
      if (data?.code) {
        navigate(`/party/${data.code}`);
      }
    } catch (_e) {
      toast.error("Nu am putut crea camera. Încearcă din nou.");
    } finally {
      setPartyCreating(false);
    }
  };

  const submitComment = async (e) => {
    e.preventDefault();
    if (!comment.trim()) return;
    try {
      const { data } = await api.post(`/videos/${id}/comments`, { content: comment });
      setComments([data, ...comments]);
      setComment("");
      if (data.coins_awarded > 0) {
        toast.success(`+${data.coins_awarded} ${t("common.coins")}!`, { icon: "🪙" });
        refresh?.();
      }
    } catch (err) {
      toast.error(err.response?.data?.detail || "Comment failed");
    }
  };

  const toggleLike = async () => {
    if (!user) return toast.error(t("auth.signIn"));
    const { data } = await api.post(`/videos/${id}/like`);
    setVideo({ ...video, likes: data.liked ? [...(video.likes || []), user.id] : (video.likes || []).filter((x) => x !== user.id) });
    if (data.coins_awarded > 0) {
      toast.success(`+${data.coins_awarded} ${t("common.coins")}!`, { icon: "🪙" });
      refresh?.();
    }
  };

  const delComment = async (cid) => {
    await api.delete(`/comments/${cid}`);
    setComments(comments.filter((c) => c.id !== cid));
  };

  // Report dialog state
  const [reportOpen, setReportOpen] = useState(false);
  const [reportReason, setReportReason] = useState("");
  const [reportBusy, setReportBusy] = useState(false);
  const submitReport = async () => {
    const reason = reportReason.trim();
    if (!reason) return toast.error(t("report.reasonRequired") || "Scrie motivul");
    setReportBusy(true);
    try {
      await api.post(`/videos/${id}/report`, { reason });
      toast.success(t("report.sent") || "Raport trimis. Mulțumim!");
      setReportOpen(false);
      setReportReason("");
    } catch (err) {
      toast.error(err.response?.data?.detail || "Eroare");
    } finally {
      setReportBusy(false);
    }
  };

  if (!video) return <Layout><div className="text-zinc-500">{t("page.loading")}</div></Layout>;

  const isVipVideo = video.access_tier === "vip";
  const isProVideo = video.access_tier === "pro";
  // The server is the source of truth for locked state (it already applied the
  // tier hierarchy + admin bypass). Fall back to a client-side check only when
  // the server left the flag unset AND the client-side user object is fresh.
  const isLocked = video.locked === true;
  const hasPlayable = (video.renditions || []).length > 0;
  const isProcessing = !isLocked && (!hasPlayable || video.status === "processing");
  // Non-paying users on PRO/VIP videos see a short preview + paywall overlay.
  const hasPreview = isLocked && !!video.preview_url;
  const lockedTier = video.locked_tier || (video.access_tier === "vip" ? "vip" : "pro");

  return (
    <Layout recommendations={recs}>
      <div data-testid="watch-page">
        <div className="aspect-video bg-black rounded-lg overflow-hidden relative">
          {hasPreview ? (
            <PreviewPlayer video={video} lockedTier={lockedTier} />
          ) : isLocked ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-950 text-center px-6" data-testid="locked-view">
              <Lock size={48} className={isVipVideo ? "vip-gradient-text mb-3" : "text-rose-500 mb-3"} />
              <h3 className="text-xl font-semibold mb-1">
                {isVipVideo ? "Conținut VIP" : t("player.proLocked")}
              </h3>
              <p className="text-zinc-400 mb-4">
                {isVipVideo
                  ? "Ai nevoie de un abonament VIP pentru a vedea acest episod."
                  : t("player.proLocked.body")}
              </p>
              {video.preview_pending && (
                <p className="text-xs text-zinc-500 mb-4 flex items-center gap-2" data-testid="preview-pending">
                  <Loader2 size={14} className="animate-spin" /> Se pregătește preview-ul gratuit…
                </p>
              )}
              {isVipVideo ? (
                <Link to="/vip" data-testid="upgrade-vip-btn">
                  <Button className="vip-gradient text-black font-bold border-0">
                    <Crown size={14} className="mr-1" /> Devino VIP
                  </Button>
                </Link>
              ) : (
                <Link to="/pro"><Button className="pro-gradient text-white border-0">{t("player.upgrade")}</Button></Link>
              )}
            </div>
          ) : isProcessing ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-950 text-center px-6" data-testid="processing-view">
              <Loader2 size={42} className="text-rose-500 mb-4 animate-spin" />
              <p className="text-zinc-200 max-w-md">{t("player.processing")}</p>
              {video.progress != null && (
                <div className="w-64 mt-5">
                  <Progress value={video.progress} className="h-2" />
                  <div className="text-xs text-zinc-500 mt-2">{video.progress}%</div>
                </div>
              )}
            </div>
          ) : currentRendition ? (
            <VideoPlayer
              video={video}
              currentRendition={currentRendition}
              resolution={resolution}
              setResolution={setResolution}
              allowDownload={allowDownload}
              onEnded={startAutoplay}
              autoPlay={autoPlayOnLoad}
              enableReactions={!video.is_short && !video.is_hentai}
            >
              {nextInSeries && autoplayCountdown !== null && (
                <div
                  className="absolute inset-0 z-40 flex items-center justify-center bg-black/85 backdrop-blur-sm"
                  data-testid="autoplay-overlay"
                >
                  <div className="max-w-md w-full text-center px-6">
                    <div className="text-xs uppercase tracking-[0.24em] text-zinc-500 mb-2">
                      Următorul episod în {autoplayCountdown}…
                    </div>
                    {nextInSeries.thumbnail_url && (
                      <img
                        src={mediaUrl(nextInSeries.thumbnail_url)}
                        alt=""
                        className="mx-auto mb-3 rounded-md max-h-40 object-cover shadow-lg"
                      />
                    )}
                    <h3 className="text-lg font-semibold text-zinc-50 mb-4 line-clamp-2">
                      {nextInSeries.title}
                    </h3>
                    <div className="flex justify-center gap-2">
                      <Button
                        variant="outline"
                        onClick={clearAutoplay}
                        className="border-zinc-700 hover:bg-zinc-800"
                        data-testid="autoplay-cancel"
                      >
                        Anulează
                      </Button>
                      <Button
                        onClick={() => { clearAutoplay(); goToNextEpisode(); }}
                        className="pro-gradient text-white border-0"
                        data-testid="autoplay-play-now"
                      >
                        Redă acum
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </VideoPlayer>
          ) : (
            <div className="absolute inset-0 flex items-center justify-center text-zinc-500">
              {video.status}...
            </div>
          )}
        </div>

        <div className="flex items-center justify-between mt-5 mb-2 flex-wrap gap-2">
          <h1 className="text-2xl sm:text-3xl font-bold font-heading">{video.title}</h1>
          <div className="flex items-center gap-2 flex-wrap">
            {nextInSeries && (
              <button
                type="button"
                onClick={goToNextEpisode}
                className="text-xs px-3 py-1.5 rounded-md bg-zinc-800 hover:bg-zinc-700 text-zinc-100 flex items-center gap-1.5 transition-colors"
                data-testid="next-episode-btn"
                title={nextInSeries.title}
              >
                Next → <span className="text-zinc-400 max-w-[220px] truncate">{nextInSeries.title}</span>
              </button>
            )}
            {video.access_tier === "vip" ? (
              <span className="vip-gradient text-black text-xs font-bold px-3 py-1 rounded-md flex items-center gap-1" data-testid="watch-vip-badge">
                <Crown size={12} /> VIP
              </span>
            ) : video.access_tier === "pro" && (
              <span className="pro-gradient text-white text-xs font-semibold px-3 py-1 rounded-md flex items-center gap-1" data-testid="watch-pro-badge">
                <Crown size={12} /> PRO
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 sm:gap-4 mb-4">
          <button
            onClick={toggleLike}
            className={`inline-flex items-center gap-2 px-4 py-2 rounded-full text-sm font-medium transition-colors border ${
              user && video.likes?.includes(user.id)
                ? "bg-rose-500 border-rose-500 text-white"
                : "bg-zinc-900 border-zinc-800 text-zinc-200 hover:bg-zinc-800"
            }`}
            data-testid="like-btn"
          >
            <ThumbsUp size={14} className={user && video.likes?.includes(user.id) ? "fill-white" : ""} />
            <span>Like</span>
            <span className="text-zinc-400">·</span>
            <span>{video.likes?.length || 0}</span>
          </button>
          <span className="text-zinc-500 text-sm flex items-center gap-1.5"><Eye size={14} /> {video.views} {t("video.views")}</span>
          <button
            onClick={() => setReportOpen(true)}
            className="inline-flex items-center gap-1.5 text-sm text-zinc-400 hover:text-rose-400 transition-colors"
            data-testid="report-btn"
            type="button"
          >
            <Flag size={14} /> {t("report.button") || "Report"}
          </button>
          <button
            onClick={openPartyDialog}
            className="inline-flex items-center gap-1.5 text-sm text-zinc-400 hover:text-fuchsia-400 transition-colors"
            data-testid="party-btn"
            type="button"
            title="Vizionează sincron cu prietenii"
          >
            <Users size={14} /> Vizionare în grup
          </button>
          {/* Uploader — opens profile in a new tab on Ctrl/Cmd+click; users can also right-click → "open in new tab". */}
          <a
            href={`/profile/${video.uploader_id}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-zinc-400 hover:text-zinc-100 text-sm"
            data-testid="uploader-link"
          >
            @{video.uploader_username}
          </a>
          {category && (
            <a
              href={`/category/${category.id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-sm text-zinc-300 bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 px-3 py-1 rounded-full transition-colors"
              data-testid="video-category-link"
            >
              <Folder size={12} /> {categoryLabel(category, lang)}
            </a>
          )}
        </div>

        {/* ─── Subtitle (CC) selection hint — shown only when the video
             actually has one or more subtitle tracks. Brand accent chenar. */}
        {(video.subtitles || []).length > 0 && (
          <div
            className="relative bg-gradient-to-br from-rose-500/10 via-orange-500/5 to-amber-500/10 border border-rose-500/40 rounded-lg px-4 py-3 mb-4 shadow-[0_0_24px_rgba(244,63,94,0.08)]"
            data-testid="cc-instructions"
          >
            <div className="absolute left-0 top-0 bottom-0 w-1 bg-gradient-to-b from-rose-500 to-amber-400 rounded-l-lg" />
            <div className="pl-2 space-y-1.5">
              <p className="text-sm text-zinc-100 leading-snug flex flex-wrap items-center gap-x-1">
                <span className="text-rose-300 font-semibold tracking-wide">[RO]</span>
                <span>Pentru a selecta subtitrarea dorită la videoclip, vă rugăm să apăsați pe butonul</span>
                <span className="inline-flex items-center justify-center w-7 h-7 mx-0.5 bg-black/80 border border-rose-500/60 rounded text-rose-200 align-middle" aria-label="buton subtitrări">
                  <Subtitles size={16} />
                </span>
                <span>din partea dreapta jos a videoclipului.</span>
              </p>
              <p className="text-sm text-zinc-300 leading-snug flex flex-wrap items-center gap-x-1">
                <span className="text-amber-300 font-semibold tracking-wide">[EN]</span>
                <span>To choose the subtitles for this video, please click the</span>
                <span className="inline-flex items-center justify-center w-7 h-7 mx-0.5 bg-black/80 border border-amber-500/60 rounded text-amber-200 align-middle" aria-label="subtitle button">
                  <Subtitles size={16} />
                </span>
                <span>button at the bottom-right of the player.</span>
              </p>
            </div>
          </div>
        )}

        {video.description && (
          <div className="bg-zinc-900 border border-zinc-800 rounded-lg p-4 mb-6 text-zinc-300 whitespace-pre-line">{video.description}</div>
        )}

        {video.tags?.length > 0 && (
          <div className="flex flex-wrap gap-2 mb-6">
            {video.tags.map((tg) => <span key={tg} className="text-xs bg-zinc-800 text-zinc-300 px-2 py-1 rounded">#{tg}</span>)}
          </div>
        )}

        {/* Comments */}
        <div className="mt-8" data-testid="comments-section">
          <h2 className="text-xl font-semibold mb-4">{t("comments.title")} ({comments.length})</h2>
          {user ? (
            <form onSubmit={submitComment} className="flex gap-3 mb-6 items-start">
              <FramedAvatar
                src={user.avatar_url}
                username={user.username}
                size={56}
                frame={null}
                className="flex-shrink-0 hidden sm:inline-block"
              />
              <Textarea
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder={t("comments.placeholder")}
                className="bg-zinc-900 border-zinc-800 min-h-[88px] text-base"
                rows={3}
                data-testid="comment-input"
              />
              <Button type="submit" className="pro-gradient text-white border-0 self-end h-10 px-4" data-testid="comment-submit">
                <Send size={16} />
              </Button>
            </form>
          ) : (
            <p className="text-zinc-500 mb-4">{t("comments.signInToComment")}</p>
          )}
          <div className="space-y-4">
            {comments.map((c) => (
              <div
                key={c.id}
                className="flex gap-4 bg-zinc-900 border border-zinc-800 rounded-lg p-4"
                data-testid={`comment-${c.id}`}
              >
                <a
                  href={`/profile/${c.user_id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-shrink-0"
                >
                  <FramedAvatar
                    src={c.avatar_url}
                    username={c.username}
                    size={100}
                    frame={c.frame || null}
                    data-testid={`comment-avatar-${c.id}`}
                  />
                </a>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <a
                      href={`/profile/${c.user_id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-semibold text-base hover:text-rose-300 transition-colors"
                      data-testid={`comment-author-${c.id}`}
                    >
                      @{c.username}
                    </a>
                    {(user?.id === c.user_id || user?.role === "admin") && (
                      <button
                        onClick={() => delComment(c.id)}
                        className="text-zinc-500 hover:text-red-400"
                        data-testid={`comment-delete-${c.id}`}
                      >
                        <Trash2 size={16} />
                      </button>
                    )}
                  </div>
                  <p className="text-zinc-200 mt-2 whitespace-pre-line text-base leading-relaxed">{c.content}</p>
                </div>
              </div>
            ))}
            {comments.length === 0 && <p className="text-zinc-500 text-sm">{t("comments.empty")}</p>}
          </div>
        </div>
      </div>

      <Dialog open={reportOpen} onOpenChange={(o) => { if (!reportBusy) setReportOpen(o); }}>
        <DialogContent className="bg-zinc-950 border-zinc-800 text-zinc-100" data-testid="report-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-lg">
              <Flag size={18} className="text-rose-500" />
              {t("report.title") || "Raportează episodul"}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="text-sm text-zinc-400">
              <span className="text-zinc-500">{t("report.episode") || "Episod"}: </span>
              <span className="text-zinc-200 font-medium">{video?.title}</span>
            </div>
            <Textarea
              value={reportReason}
              onChange={(e) => setReportReason(e.target.value)}
              placeholder={t("report.placeholder") || "Descrie motivul (link rupt, conținut neadecvat, duplicat, etc.)…"}
              maxLength={2000}
              rows={5}
              className="bg-zinc-900 border-zinc-800"
              data-testid="report-reason"
            />
            <div className="text-xs text-zinc-500 text-right">{reportReason.length}/2000</div>
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setReportOpen(false)}
              disabled={reportBusy}
              className="text-zinc-300 hover:bg-zinc-800"
              data-testid="report-cancel"
            >
              {t("common.cancel") || "Anulează"}
            </Button>
            <Button
              onClick={submitReport}
              disabled={reportBusy || !reportReason.trim()}
              className="pro-gradient text-white border-0"
              data-testid="report-submit"
            >
              {reportBusy ? (<><Loader2 size={14} className="animate-spin mr-1" /> {t("report.sending") || "Se trimite…"}</>) : (t("report.submit") || "Trimite")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Create Watch Party dialog (public vs private + nume) ─── */}
      <Dialog open={partyDialogOpen} onOpenChange={(o) => { if (!partyCreating) setPartyDialogOpen(o); }}>
        <DialogContent className="bg-zinc-950 border-zinc-800 text-zinc-100 sm:max-w-md" data-testid="party-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-lg">
              <Users className="text-fuchsia-400" size={18} /> Vizionare în grup
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-5 py-2">
            <div>
              <label className="block text-xs uppercase tracking-wider text-zinc-400 mb-2">
                Numele tău afișat celorlalți
              </label>
              <input
                type="text"
                value={partyGuestName}
                onChange={(e) => setPartyGuestName(e.target.value)}
                placeholder="Numele tău"
                maxLength={40}
                className="w-full bg-zinc-900 border border-zinc-800 rounded-md px-3 py-2 text-sm focus:outline-none focus:border-fuchsia-500"
                data-testid="party-dialog-name"
              />
            </div>
            <div>
              <label className="block text-xs uppercase tracking-wider text-zinc-400 mb-2">
                Vizibilitate cameră
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setPartyIsPublic(true)}
                  className={`flex flex-col items-center text-center p-3 rounded-lg border transition-all ${
                    partyIsPublic
                      ? "border-emerald-500 bg-emerald-500/10 shadow-[0_0_12px_rgba(16,185,129,0.25)]"
                      : "border-zinc-800 bg-zinc-900 hover:border-zinc-700"
                  }`}
                  data-testid="party-dialog-public"
                >
                  <Globe size={22} className={partyIsPublic ? "text-emerald-400 mb-1" : "text-zinc-500 mb-1"} />
                  <div className="text-sm font-semibold">Publică</div>
                  <div className="text-[11px] text-zinc-400 leading-tight mt-0.5">
                    Apare în Party Rooms
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setPartyIsPublic(false)}
                  className={`flex flex-col items-center text-center p-3 rounded-lg border transition-all ${
                    !partyIsPublic
                      ? "border-fuchsia-500 bg-fuchsia-500/10 shadow-[0_0_12px_rgba(217,70,239,0.25)]"
                      : "border-zinc-800 bg-zinc-900 hover:border-zinc-700"
                  }`}
                  data-testid="party-dialog-private"
                >
                  <Lock size={22} className={!partyIsPublic ? "text-fuchsia-400 mb-1" : "text-zinc-500 mb-1"} />
                  <div className="text-sm font-semibold">Privată</div>
                  <div className="text-[11px] text-zinc-400 leading-tight mt-0.5">
                    Doar prin link
                  </div>
                </button>
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              className="border-zinc-700"
              onClick={() => setPartyDialogOpen(false)}
              disabled={partyCreating}
              data-testid="party-dialog-cancel"
            >
              Anulează
            </Button>
            <Button
              onClick={createParty}
              disabled={partyCreating}
              className="pro-gradient text-white border-0"
              data-testid="party-dialog-create"
            >
              {partyCreating ? (<><Loader2 size={14} className="mr-1 animate-spin" /> Se creează…</>) : "Creează camera"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Layout>
  );
}



/* ─────────── Preview playback for locked PRO/VIP videos ───────────
 * Non-paying users still get to watch the first 15s (XXX shorts) or 30s
 * (everything else) of a locked video. When the preview ends we fade in
 * the paywall overlay with a CTA button pointing to the correct upsell
 * page (/pro for PRO videos, /vip for VIP). The user can replay the
 * teaser freely but cannot scrub past it (we clamp currentTime).
 */
const vttTime = (t) => {
  const p = t.trim().replace(",", ".").split(":").map(Number);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
};
function parseVtt(txt) {
  const out = [];
  (txt || "").replace(/\r/g, "").split(/\n\n+/).forEach((block) => {
    const lines = block.split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) return;
    const [a, b] = lines[i].split("-->");
    const text = lines.slice(i + 1).join("\n").replace(/<[^>]+>/g, "").trim();
    if (text) out.push({ start: vttTime(a), end: vttTime(b.trim().split(/\s+/)[0]), text });
  });
  return out;
}

function PreviewPlayer({ video, lockedTier }) {
  const vRef = React.useRef(null);
  const wrapRef = React.useRef(null);
  const [ended, setEnded] = React.useState(false);
  const [playing, setPlaying] = React.useState(false);
  const [time, setTime] = React.useState(0);
  const [activeTrack, setActiveTrack] = React.useState("off");
  const [controlsVisible, setControlsVisible] = React.useState(true);
  const hideTimer = React.useRef(null);
  const userPicked = React.useRef(false);
  const [cues, setCues] = React.useState([]);
  const dur = Number(video.preview_duration) || 15;
  const subs = video.subtitles || [];

  // Guard: user tries to seek past the preview → snap back and show overlay.
  const onTimeUpdate = () => {
    const el = vRef.current;
    if (!el) return;
    if (el.currentTime >= dur) {
      el.pause();
      el.currentTime = dur;
      setEnded(true);
      setPlaying(false);
    } else {
      setTime(el.currentTime);
    }
  };

  const onEnded = () => { setEnded(true); setPlaying(false); };

  const togglePlay = () => {
    const el = vRef.current;
    if (!el) return;
    if (el.paused) { el.play().catch(() => {}); setPlaying(true); }
    else { el.pause(); setPlaying(false); }
  };

  const seek = (e) => {
    const el = vRef.current;
    if (!el) return;
    const v = Math.min(Number(e.target.value), dur);
    el.currentTime = v;
    setTime(v);
  };

  const replay = () => {
    const el = vRef.current;
    if (!el) return;
    el.currentTime = 0;
    setTime(0);
    setEnded(false);
    el.play().catch(() => {});
    setPlaying(true);
  };

  const selectTrack = (id) => { userPicked.current = true; setActiveTrack(id); };

  const fmt = (s) => {
    if (!s || !isFinite(s)) return "0:00";
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, "0")}`;
  };

  // Auto-hide controls after 2.5s of inactivity (only while playing).
  const bumpControls = () => {
    setControlsVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    if (playing) {
      hideTimer.current = setTimeout(() => setControlsVisible(false), 2500);
    }
  };
  React.useEffect(() => {
    bumpControls();
    return () => { if (hideTimer.current) clearTimeout(hideTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing]);

  // Load the selected VTT same-origin and render cues ourselves (no <track>/CORS).
  React.useEffect(() => {
    if (subs.length > 0 && activeTrack === "off" && !userPicked.current) setActiveTrack(subs[0].id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subs.length]);
  React.useEffect(() => {
    setCues([]);
    if (activeTrack === "off") return;
    let cancelled = false;
    fetch(`${BACKEND_URL}/api/videos/${video.id}/subtitles/${activeTrack}/preview.vtt`)
      .then((r) => (r.ok ? r.text() : ""))
      .then((txt) => { if (!cancelled) setCues(parseVtt(txt)); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [activeTrack, video.id]);
  const cueText = cues.filter((c) => time >= c.start && time <= c.end).map((c) => c.text).join("\n");

  const isVip = lockedTier === "vip";

  return (
    <div
      ref={wrapRef}
      className="absolute inset-0 group/preview"
      data-testid="preview-player"
      onMouseMove={bumpControls}
      onMouseLeave={() => { if (playing) setControlsVisible(false); }}
    >
      <video
        ref={vRef}
        src={mediaUrl(video.preview_url)}
        className="w-full h-full object-contain bg-black cursor-pointer"
        onClick={togglePlay}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={onTimeUpdate}
        onEnded={onEnded}
        onContextMenu={(e) => e.preventDefault()}
        playsInline
      />
      {cueText && !ended && (
        <div
          className={`absolute left-0 right-0 flex justify-center px-6 pointer-events-none z-10 transition-[bottom] duration-300 ${controlsVisible ? "bottom-20" : "bottom-6"}`}
          data-testid="preview-subtitle-text"
        >
          <span className="bg-black/75 text-white text-base sm:text-lg md:text-xl leading-snug px-3 py-1 rounded whitespace-pre-line text-center max-w-3xl">
            {cueText}
          </span>
        </div>
      )}

      {/* Badge: shows during preview playback */}
      {!ended && (
        <div
          className="absolute top-3 left-3 bg-black/70 backdrop-blur-sm text-rose-200 text-[11px] font-bold px-2 py-1 rounded border border-rose-500/40 pointer-events-none z-20"
          data-testid="preview-badge"
        >
          PREVIEW · {dur}s
        </div>
      )}

      {/* Custom control bar (mimics VideoPlayer.jsx). Hidden when paywall shows. */}
      {!ended && (
        <div
          className={`absolute bottom-0 left-0 right-0 px-3 pt-10 pb-3 bg-gradient-to-t from-black/85 via-black/40 to-transparent transition-opacity duration-300 z-20 ${
            controlsVisible ? "opacity-100" : "opacity-0 pointer-events-none"
          }`}
        >
          {/* Scrubber (clamped to preview duration) */}
          <input
            type="range"
            min="0"
            max={dur}
            step="0.1"
            value={time}
            onChange={seek}
            className="w-full accent-rose-500 cursor-pointer"
            data-testid="preview-scrubber"
          />
          <div className="flex items-center gap-2 mt-2 text-zinc-100 text-sm">
            <button
              onClick={togglePlay}
              className="hover:text-rose-400 p-1"
              data-testid="preview-play"
            >
              {playing ? <Pause size={20} /> : <Play size={20} fill="currentColor" />}
            </button>
            <span className="tabular-nums text-xs text-zinc-300">{fmt(time)} / {fmt(dur)}</span>

            <div className="flex-1" />

            {/* CC (subtitles) - bottom-right */}
            {subs.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button className="hover:text-rose-400 p-1" data-testid="preview-cc">
                    <Subtitles size={18} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  side="top"
                  align="end"
                  className="bg-zinc-900 border-zinc-800 text-zinc-100"
                >
                  <DropdownMenuLabel className="text-xs">Subtitles</DropdownMenuLabel>
                  <DropdownMenuSeparator className="bg-zinc-800" />
                  <DropdownMenuItem
                    onClick={() => selectTrack("off")}
                    className={activeTrack === "off" ? "text-rose-400" : ""}
                  >
                    Off
                  </DropdownMenuItem>
                  {subs.map((s) => (
                    <DropdownMenuItem
                      key={s.id}
                      onClick={() => selectTrack(s.id)}
                      className={activeTrack === s.id ? "text-rose-400" : ""}
                      data-testid={`preview-cc-${s.id}`}
                    >
                      {s.label} <span className="text-xs text-zinc-500 ml-2">({s.language})</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      )}

      {/* Paywall overlay — shows when preview ends. */}
      {ended && (
        <div
          className="absolute inset-0 flex flex-col items-center justify-center text-center px-6 bg-gradient-to-br from-black/95 via-black/90 to-rose-950/80 backdrop-blur-sm z-30"
          data-testid="preview-paywall"
        >
          <Lock size={44} className={isVip ? "vip-gradient-text mb-3" : "text-rose-500 mb-3"} />
          <h3 className="text-2xl font-bold text-white mb-1">
            {isVip ? "Vrei să vezi tot episodul?" : "Vrei să vezi tot episodul?"}
          </h3>
          <p className="text-zinc-300 max-w-md mb-5 text-sm">
            {isVip
              ? "Acest episod este exclusiv VIP. Deblochează toate episoadele VIP cu un abonament lunar."
              : "Acest episod este rezervat membrilor PRO. Deblochează instant toate episoadele PRO."}
          </p>
          <div className="flex gap-3">
            <Button
              variant="outline"
              className="border-zinc-600 text-zinc-200 hover:bg-zinc-800"
              onClick={replay}
              data-testid="preview-replay"
            >
              Redă din nou
            </Button>
            <Link to={isVip ? "/vip" : "/pro"} data-testid="preview-cta">
              <Button className={isVip ? "vip-gradient text-black font-bold border-0" : "pro-gradient text-white border-0"}>
                {isVip ? (<><Crown size={14} className="mr-1.5" /> Devino VIP</>) : (<><Crown size={14} className="mr-1.5" /> Devino PRO</>)}
              </Button>
            </Link>
          </div>
          <div
            className={`mt-6 rounded-full p-[1.5px] shadow-lg animate-in fade-in zoom-in-95 duration-500 ${isVip ? "vip-gradient shadow-amber-500/30" : "pro-gradient shadow-rose-500/30"}`}
            data-testid="preview-duration-note"
          >
            <div className="flex items-center gap-3 rounded-full bg-black/85 px-5 py-2.5">
              <span className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-extrabold tracking-wide ${isVip ? "vip-gradient text-black" : "pro-gradient text-white"}`}>
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full rounded-full bg-current opacity-60 animate-ping" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-current" />
                </span>
                PREVIZUALIZARE {dur}s
              </span>
              <span className="flex items-center gap-1.5 text-base font-semibold text-white">
                <Lock size={16} className={isVip ? "text-amber-400" : "text-rose-400"} />
                Acces complet după abonare
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
