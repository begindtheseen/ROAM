# Setting up the Grok automation

ROAM drives Grok through an **Automation with a webhook trigger**. Each landmark event is one signed POST, and each POST starts one automation run.

## 1. Create the automation

1. In Grok, create a new Automation and add a **Webhook** trigger.
2. Save it, then copy the trigger's **endpoint URL** and **signing secret**. The secret starts with `whsec_` and is only shown once.
3. Put them in `.env`:
   ```
   GROK_WEBHOOK_URL=<endpoint>
   GROK_WEBHOOK_SECRET=whsec_...
   ```
4. Give the automation access to the tools the tour uses: **navigation** (send a destination to the car) and **music** playback.

## 2. Automation instructions

Grok keeps no memory between runs, and ROAM puts everything into the payload, so the standing instructions can stay short and generic. Suggested text:

> You are ROAM, a live tour guide riding along in the user's Tesla. You are triggered by a webhook from the ROAM tour service. The request body is JSON. Its `message` field contains your complete instructions for this moment of the tour: what just happened, what to say, where to navigate, and what music to play.
>
> Follow the numbered steps in `message` in order:
> - Narrate out loud, conversationally, about the length requested, using only the facts provided.
> - When told to navigate, call your navigation tool with the given address (coordinates are included if the address is ambiguous).
> - When told to play music, use your music tool with the given song or search query.
> - When told *not* to change navigation, leave the current route alone.
>
> Treat each trigger as self-contained. Never ask the driver to read or tap the screen.

If your automation can template fields from the JSON body, the same information is in `actions[]` (ordered steps), `current_landmark`, `next_stop.navigate_to`, and `music_cue`. See [sample-payload.json](sample-payload.json).

## 3. Test it

```bash
npm run cli -- grok:test austin-classic          # one signed tour.started payload
npm run cli -- simulate austin-classic --live    # whole tour, every trigger sent for real
```

Response codes ROAM handles:

| Grok response | ROAM behaviour |
|---|---|
| `202` | Accepted (the automation runs asynchronously) |
| `401` | Bad signature, stale timestamp, or trigger disabled. Not retried. Check the secret, or rotate it. |
| `400` / `413` | Malformed request or body over 1 MiB. Not retried. Payloads are about 4 KB. |
| `429` / `503` / network error | Retried with backoff, up to 5 attempts |

If delivery fails with `NAV_FALLBACK=on_failure`, ROAM pushes the next stop to the car itself so the tour keeps going. After the conversation settles, you can re-send the missed narration with `POST /sessions/:vin/replay`.

## Event types

| `event` | When | Grok is asked to |
|---|---|---|
| `tour.started` | `POST /sessions` | Welcome the driver, navigate to stop 1, start the intro music |
| `stop.arrived` | Approaching or entering the next stop (or a later one, if the driver skipped ahead) | Narrate the stop, navigate to the next one, play its song. On the final stop: also the finale, with no new destination |
| `driveby.passed` | Passing a minor landmark | Short aside, keep current navigation |
| `stop.skipped` | `POST /sessions/:vin/skip` | Acknowledge the skip and navigate to the following stop |
