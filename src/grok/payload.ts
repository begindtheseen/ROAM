import { haversine, metersToMiles, mpsToMph } from '../geo.ts';
import type { TourTrigger } from '../tour-engine.ts';
import type { DriveBy, MusicCue, Narration, NavTarget, Stop, Tour } from '../tours/schema.ts';

/**
 * The webhook body sent to Grok. Grok keeps no state between automation
 * runs, so every payload is self-contained: who Grok is, where the car is,
 * what has happened on the tour so far, what to say, where to navigate next
 * and what to play. `message` renders all of that as one instruction block
 * (in case the automation only hands Grok the text); the structured fields
 * carry the same information for automations that template on JSON.
 */
export interface GrokTourPayload {
  schema: 'roam.tour-trigger.v1';
  event: TourTrigger['kind'];
  event_id: string;
  occurred_at: string;
  message: string;
  actions: GrokAction[];
  persona: Tour['persona'];
  tour: {
    id: string;
    name: string;
    city: string;
    total_stops: number;
    stop_number: number | null;
    completed: boolean;
    visited: string[];
    skipped: string[];
    remaining_after_next: string[];
  };
  current_landmark: LandmarkContext | null;
  next_stop: NextStopContext | null;
  music_cue: MusicCue | null;
  vehicle: {
    vin_last4: string;
    location: { lat: number; lon: number } | null;
    speed_mph: number | null;
    heading_deg: number | null;
    detection: string | null;
    eta_seconds: number | null;
  };
}

export type GrokAction =
  | { type: 'narrate'; subject: string; prompt: string; facts: string[]; target_seconds: number }
  | { type: 'navigate'; name: string; address: string; lat: number; lon: number }
  | { type: 'keep_navigation'; reason: string }
  | { type: 'end_navigation'; reason: string }
  | ({ type: 'music' } & MusicCue);

export interface LandmarkContext {
  id: string;
  name: string;
  kind: 'stop' | 'drive_by' | 'intro';
  address: string | null;
  narration: Narration;
  suggested_visit_minutes: number | null;
}

export interface NextStopContext {
  id: string;
  name: string;
  stop_number: number;
  navigate_to: NavTarget;
  distance_miles: number | null;
  teaser: string;
}

export function buildGrokPayload(trigger: TourTrigger): GrokTourPayload {
  const { tour, session } = trigger;
  const stops = tour.stops;
  const byId = (id: string) => stops.find((s) => s.id === id)?.name ?? id;

  // What is being narrated right now.
  let landmark: LandmarkContext | null = null;
  let music: MusicCue | null = null;
  let finale: Narration | null = null;
  const stop = trigger.stopIndex !== undefined ? stops[trigger.stopIndex] : undefined;
  const driveBy = trigger.driveById ? tour.driveBys.find((d) => d.id === trigger.driveById) : undefined;

  switch (trigger.kind) {
    case 'tour.started':
      landmark = { id: 'intro', name: tour.name, kind: 'intro', address: null, narration: tour.intro.narration, suggested_visit_minutes: null };
      music = tour.intro.music ?? null;
      break;
    case 'stop.arrived':
      if (stop) {
        landmark = stopContext(stop);
        music = stop.music ?? null;
      }
      if (trigger.isFinalStop) {
        finale = tour.finale.narration;
        music = tour.finale.music ?? music;
      }
      break;
    case 'driveby.passed':
      if (driveBy) {
        landmark = driveByContext(driveBy);
        music = driveBy.music ?? null;
      }
      break;
    case 'stop.skipped':
      if (trigger.isFinalStop) finale = tour.finale.narration;
      break;
  }

  // Where to go next. For drive-bys the route is unchanged but we still say where it goes.
  const nextIndex = session.nextStopIndex;
  const next = stops[nextIndex];
  const dist = next && session.lastFix ? haversineMiles(session.lastFix, next) : null;
  const nextStop: NextStopContext | null = next
    ? {
        id: next.id,
        name: next.name,
        stop_number: nextIndex + 1,
        navigate_to: navTarget(next),
        distance_miles: dist,
        teaser: next.narration.prompt.split(/(?<=\.)\s/)[0] ?? next.name,
      }
    : null;

  const actions: GrokAction[] = [];
  if (landmark) {
    actions.push({
      type: 'narrate',
      subject: landmark.name,
      prompt: landmark.narration.prompt,
      facts: landmark.narration.facts,
      target_seconds: landmark.narration.targetSeconds,
    });
  }
  if (finale) {
    actions.push({ type: 'narrate', subject: `${tour.name} wrap-up`, prompt: finale.prompt, facts: finale.facts, target_seconds: finale.targetSeconds });
  }
  if (trigger.kind === 'driveby.passed') {
    actions.push({ type: 'keep_navigation', reason: next ? `Already routed to ${next.name}.` : 'Tour route unchanged.' });
  } else if (nextStop) {
    actions.push({ type: 'navigate', name: nextStop.name, ...nextStop.navigate_to });
  } else {
    actions.push({ type: 'end_navigation', reason: 'Tour complete; no further destination.' });
  }
  if (music) actions.push({ type: 'music', ...music });

  const visited = session.stops.filter((s) => s.status === 'arrived').map((s) => byId(s.id));
  const skipped = session.stops.filter((s) => s.status === 'skipped').map((s) => byId(s.id));
  const remainingAfterNext = stops.slice(nextIndex + 1).map((s) => s.name);
  const fix = session.lastFix;

  const payload: GrokTourPayload = {
    schema: 'roam.tour-trigger.v1',
    event: trigger.kind,
    event_id: trigger.eventId,
    occurred_at: new Date(trigger.ts).toISOString(),
    message: '',
    actions,
    persona: tour.persona,
    tour: {
      id: tour.id,
      name: tour.name,
      city: tour.city,
      total_stops: stops.length,
      stop_number: trigger.stopIndex !== undefined ? trigger.stopIndex + 1 : null,
      completed: session.status === 'completed',
      visited,
      skipped,
      remaining_after_next: remainingAfterNext,
    },
    current_landmark: landmark,
    next_stop: nextStop,
    music_cue: music,
    vehicle: {
      vin_last4: session.vin.slice(-4),
      location: fix ? { lat: round(fix.lat, 5), lon: round(fix.lon, 5) } : null,
      speed_mph: fix?.speedMps !== undefined ? Math.round(mpsToMph(fix.speedMps)) : null,
      heading_deg: fix?.headingDeg !== undefined ? Math.round(fix.headingDeg) : null,
      detection: trigger.geofence?.detection ?? null,
      eta_seconds: trigger.geofence?.etaSeconds ?? null,
    },
  };
  payload.message = renderMessage(payload, trigger);
  return payload;
}

function renderMessage(p: GrokTourPayload, t: TourTrigger): string {
  const L: string[] = [];
  L.push(`ROAM live tour update (${p.event}). You are ${p.persona.name}, narrating "${p.tour.name}" to the driver of this Tesla in ${p.tour.city}.`);
  L.push('You have no memory of earlier updates. Everything you need is below; treat it as the current state of the tour.');
  L.push('');

  L.push('WHAT JUST HAPPENED');
  switch (p.event) {
    case 'tour.started':
      L.push(`The driver just started the tour. ${p.tour.total_stops} stops in total.`);
      break;
    case 'stop.arrived': {
      const how =
        p.vehicle.detection === 'predicted'
          ? `The car is about ${p.vehicle.eta_seconds ?? 'a few'} seconds from`
          : p.vehicle.detection === 'segment'
            ? 'The car just passed'
            : 'The car has arrived at';
      L.push(`${how} stop ${p.tour.stop_number} of ${p.tour.total_stops}: ${p.current_landmark?.name}${p.current_landmark?.address ? ` (${p.current_landmark.address})` : ''}.`);
      if (t.skippedStopIds.length) L.push(`The driver skipped: ${namesFor(t, t.skippedStopIds).join(', ')}. Don't dwell on it.`);
      if (t.isFinalStop) L.push('This is the final stop of the tour.');
      break;
    }
    case 'driveby.passed':
      L.push(`The car is passing ${p.current_landmark?.name}. This is a quick aside, not a tour stop.`);
      break;
    case 'stop.skipped':
      L.push(`The driver asked to skip ${namesFor(t, t.skippedStopIds).join(', ')}.`);
      break;
  }
  L.push('');

  L.push('DO THIS, IN ORDER');
  let n = 1;
  for (const a of p.actions) {
    switch (a.type) {
      case 'narrate':
        L.push(`${n++}. Narrate about ${a.subject} for roughly ${a.target_seconds} seconds. Angle: ${a.prompt}`);
        if (a.facts.length) {
          L.push('   Draw only on these facts (do not invent dates or numbers):');
          for (const f of a.facts) L.push(`   - ${f}`);
        }
        break;
      case 'navigate':
        L.push(`${n++}. Use your navigation tool to send the car to the next stop, ${a.name}: "${a.address}" (${a.lat}, ${a.lon}). Tell the driver where you're heading in one sentence.`);
        break;
      case 'keep_navigation':
        L.push(`${n++}. Do not change navigation. ${a.reason}`);
        break;
      case 'end_navigation':
        L.push(`${n++}. Do not set a new destination. ${a.reason}`);
        break;
      case 'music': {
        const what = a.title ? `"${a.title}"${a.artist ? ` by ${a.artist}` : ''}` : (a.query ?? 'music');
        if (a.action === 'pause') L.push(`${n++}. Pause the music.`);
        else if (a.action === 'continue') L.push(`${n++}. Keep the current music playing.`);
        else {
          const when = a.timing === 'under_narration' ? 'Start it quietly under your narration' : 'Play it after you finish talking';
          L.push(`${n++}. ${when}: ${what}${a.query ? ` (search: "${a.query}")` : ''}.${a.intro ? ` You can introduce it with something like: "${a.intro}"` : ''}`);
        }
        break;
      }
    }
  }
  L.push('');

  L.push('TOUR STATE');
  if (p.tour.visited.length) L.push(`Visited: ${p.tour.visited.join(', ')}.`);
  if (p.tour.skipped.length) L.push(`Skipped: ${p.tour.skipped.join(', ')}.`);
  if (p.next_stop) {
    const d = p.next_stop.distance_miles !== null ? `, about ${p.next_stop.distance_miles} mi away` : '';
    L.push(`Next: stop ${p.next_stop.stop_number}, ${p.next_stop.name}${d}.`);
  }
  if (p.tour.remaining_after_next.length) L.push(`After that: ${p.tour.remaining_after_next.join(', ')}.`);
  if (p.vehicle.speed_mph !== null) L.push(`Car speed: about ${p.vehicle.speed_mph} mph.`);
  L.push('');

  L.push(`STYLE: ${p.persona.style}`);
  L.push('SAFETY: The driver is driving. Keep everything hands-free and eyes-on-the-road; never ask them to read or tap the screen.');
  return L.join('\n');
}

function stopContext(s: Stop): LandmarkContext {
  return {
    id: s.id,
    name: s.name,
    kind: 'stop',
    address: s.address,
    narration: s.narration,
    suggested_visit_minutes: s.suggestedVisitMinutes ?? null,
  };
}

function driveByContext(d: DriveBy): LandmarkContext {
  return { id: d.id, name: d.name, kind: 'drive_by', address: null, narration: d.narration, suggested_visit_minutes: null };
}

function navTarget(s: Stop): NavTarget {
  return s.navigate ?? { address: s.address, lat: s.lat, lon: s.lon };
}

function namesFor(t: TourTrigger, ids: string[]): string[] {
  return ids.map((id) => t.tour.stops.find((s) => s.id === id)?.name ?? id);
}

function haversineMiles(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  return round(metersToMiles(haversine(a, b)), 1);
}

function round(n: number, dp: number): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
