import { z } from 'zod';

export const MusicCueSchema = z.object({
  /** What Grok should do with the music when this landmark is triggered. */
  action: z.enum(['play', 'continue', 'pause', 'resume']).default('play'),
  title: z.string().optional(),
  artist: z.string().optional(),
  /** Free-text search query handed to Grok's music tool. */
  query: z.string().optional(),
  mood: z.string().optional(),
  /** One line Grok can use to introduce the song. */
  intro: z.string().optional(),
  /** Talk first, then play — or start the song quietly under the narration. */
  timing: z.enum(['after_narration', 'under_narration']).default('after_narration'),
});
export type MusicCue = z.infer<typeof MusicCueSchema>;

export const NarrationSchema = z.object({
  /** The angle for Grok to take; Grok writes the actual words. */
  prompt: z.string(),
  /** Verified facts Grok should draw from (keeps it from inventing history). */
  facts: z.array(z.string()).default([]),
  /** Rough length target for the spoken narration. */
  targetSeconds: z.number().int().positive().default(60),
});
export type Narration = z.infer<typeof NarrationSchema>;

const LatLonFields = {
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
};

export const NavTargetSchema = z.object({
  /** Address string handed to Grok's navigation tool. */
  address: z.string(),
  ...LatLonFields,
});
export type NavTarget = z.infer<typeof NavTargetSchema>;

export const StopSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  address: z.string(),
  /** Geofence centre. */
  ...LatLonFields,
  /** Geofence radius before GPS slop is added. Defaults to tour default. */
  radiusM: z.number().positive().optional(),
  /** Where the car should actually be routed (parking lot, drop-off). Defaults to address/lat/lon. */
  navigate: NavTargetSchema.optional(),
  narration: NarrationSchema,
  music: MusicCueSchema.optional(),
  /** Suggested stop time if the driver wants to get out, for Grok to mention. */
  suggestedVisitMinutes: z.number().int().nonnegative().optional(),
});
export type Stop = z.infer<typeof StopSchema>;

export const DriveBySchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  ...LatLonFields,
  radiusM: z.number().positive().optional(),
  narration: NarrationSchema,
  music: MusicCueSchema.optional(),
});
export type DriveBy = z.infer<typeof DriveBySchema>;

export const TourSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string(),
    city: z.string(),
    description: z.string(),
    persona: z.object({
      name: z.string().default('ROAM'),
      style: z.string(),
    }),
    defaults: z
      .object({
        radiusM: z.number().positive().default(75),
        /** Fire the narration webhook on predicted approach, or only on actual entry. */
        trigger: z.enum(['approach', 'enter']).default('approach'),
      })
      .default({ radiusM: 75, trigger: 'approach' }),
    intro: z.object({
      narration: NarrationSchema,
      music: MusicCueSchema.optional(),
    }),
    stops: z.array(StopSchema).min(1),
    driveBys: z.array(DriveBySchema).default([]),
    finale: z.object({
      narration: NarrationSchema,
      music: MusicCueSchema.optional(),
    }),
  })
  .superRefine((tour, ctx) => {
    const ids = new Set<string>();
    for (const item of [...tour.stops, ...tour.driveBys]) {
      if (ids.has(item.id)) ctx.addIssue({ code: 'custom', message: `duplicate id "${item.id}"` });
      ids.add(item.id);
    }
  });
export type Tour = z.infer<typeof TourSchema>;
