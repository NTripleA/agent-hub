'use client';

/**
 * The review player from the Inbox design: play/pause, a waveform drawn from
 * hub-helper's cached peaks, and scrubbing. Seeking sets currentTime; the
 * browser then asks /api/media/:id for a byte range, which hub-helper serves
 * as 206 (media.ts), so an hour-long track seeks without downloading it all.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

import type { InboxMedia } from '@contract';
import { api } from '@/lib/api';
import { clock } from '@/lib/time';
import { Icon } from '../Icons';

/** Folds peaks into `count` bars by taking the loudest value in each span. */
function bars(peaks: number[], count: number): number[] {
  if (peaks.length === 0) {
    return [];
  }
  const out: number[] = [];
  for (let bar = 0; bar < count; bar += 1) {
    const from = Math.floor((bar * peaks.length) / count);
    const to = Math.max(from + 1, Math.floor(((bar + 1) * peaks.length) / count));
    let loudest = 0;
    for (let i = from; i < to && i < peaks.length; i += 1) {
      loudest = Math.max(loudest, peaks[i] ?? 0);
    }
    out.push(loudest);
  }
  return out;
}

export function AudioPlayer({ media, compact = false }: { media: InboxMedia; compact?: boolean }) {
  const audio = useRef<HTMLAudioElement>(null);
  const wave = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(media.duration_ms ? media.duration_ms / 1000 : 0);
  const [peaks, setPeaks] = useState<number[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const dragging = useRef(false);

  useEffect(() => {
    // The player is keyed by media id (ItemDetail), so a new file always starts with fresh state.
    const controller = new AbortController();
    api.peaks(media.id, controller.signal).then((value) => {
      setPeaks(value.peaks);
      setDuration((current) => current || value.durationMs / 1000);
    }).catch(() => {
      if (!controller.signal.aborted) {
        setPeaks([]);
      }
    });
    return () => controller.abort();
  }, [media.id]);

  const shown = useMemo(() => (peaks && peaks.length ? bars(peaks, compact ? 48 : 90) : null), [peaks, compact]);
  const progress = duration > 0 ? Math.min(1, position / duration) : 0;

  const seekTo = useCallback((seconds: number) => {
    const element = audio.current;
    if (!element || !duration) {
      return;
    }
    const target = Math.max(0, Math.min(duration, seconds));
    element.currentTime = target;
    setPosition(target);
  }, [duration]);

  const seekFromPointer = (event: PointerEvent<HTMLDivElement>) => {
    const box = wave.current?.getBoundingClientRect();
    if (!box || box.width === 0) {
      return;
    }
    seekTo(((event.clientX - box.left) / box.width) * duration);
  };

  const toggle = async () => {
    const element = audio.current;
    if (!element) {
      return;
    }
    if (element.paused) {
      try {
        await element.play();
      } catch {
        setProblem('This file can’t play in this browser.');
      }
    } else {
      element.pause();
    }
  };

  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 30 : 5;
    const moves: Record<string, number> = { ArrowLeft: position - step, ArrowRight: position + step, Home: 0, End: duration };
    const target = moves[event.key];
    if (target !== undefined) {
      event.preventDefault();
      seekTo(target);
    }
  };

  return (
    <div className="player" data-testid="player">
      <audio
        ref={audio}
        src={media.url}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(event) => {
          if (!dragging.current) {
            setPosition(event.currentTarget.currentTime);
          }
        }}
        onLoadedMetadata={(event) => {
          if (Number.isFinite(event.currentTarget.duration)) {
            setDuration(event.currentTarget.duration);
          }
        }}
        onError={() => setProblem('The file couldn’t be loaded.')}
      />
      <button type="button" className="play" aria-label={playing ? 'Pause' : 'Play'} onClick={() => void toggle()}>
        {playing ? <Icon.Pause /> : <Icon.Play />}
      </button>
      <div className="player-body">
        <div
          ref={wave}
          className="wave"
          role="slider"
          tabIndex={0}
          aria-label={`Position in ${media.name}`}
          aria-valuemin={0}
          aria-valuemax={Math.round(duration)}
          aria-valuenow={Math.round(position)}
          aria-valuetext={`${clock(position)} of ${clock(duration)}`}
          onKeyDown={onKey}
          onPointerDown={(event) => {
            dragging.current = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            seekFromPointer(event);
          }}
          onPointerMove={(event) => {
            if (dragging.current) {
              seekFromPointer(event);
            }
          }}
          onPointerUp={() => {
            dragging.current = false;
          }}
          onPointerCancel={() => {
            dragging.current = false;
          }}
        >
          {shown ? shown.map((value, index) => (
            <span key={index} className={(index + 0.5) / shown.length <= progress ? 'played' : undefined} style={{ height: `${Math.round((0.12 + 0.88 * value) * 100)}%` }} />
          )) : (
            <div className="wave-flat"><i style={{ width: `${progress * 100}%` }} /></div>
          )}
        </div>
        <div className="times"><span data-testid="position">{clock(position)}</span><span>{clock(duration)}</span></div>
        {problem ? <span className="form-error">{problem}</span> : null}
      </div>
    </div>
  );
}
