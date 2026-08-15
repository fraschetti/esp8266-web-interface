/*
 * This file is part of the esp8266 web interface
 *
 * Copyright (C) 2018 Johannes Huebner <dev@johanneshuebner.com>
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <http://www.gnu.org/licenses/>.
 *
 */

// Feeds Instruments widgets from the app's two existing acquisition paths
// rather than inventing a third: the shared 2s paramsCache poll (see ui.js's
// finishRefresh(), which calls onSlowPollTick() once paramsCache is fresh)
// and a single shared inverter.getValues() fast loop, modeled on
// ui.acquireFavoritesLive() -- same self-recursing-callback pattern, same
// pauseAutoReload()/resumeAutoReload()/setAutoReloadControlVisible() calls
// so it can't run concurrently with the normal poll, plot mode, or
// favorites-live.
//
// Fast vs. slow is decided by whether anything is currently subscribed --
// not capped by subscriber count: inverter.getValues() only stays on the
// fast "stream" wire path for <=10 items (libopeninv's ParamStream has a
// fixed 10-slot request array), falling back to "get" above that, but a
// "stream" reply only ever contains the values actually requested (unlike
// the ambient poll's full "json" dump) -- so it's worth staying fast past
// 10 names via more than one sequential round trip per tick. See
// _runFastLoop()/_runChunk() for the chunking.
var datastore = {

    // name -> [callback, callback, ...]. Multiple widgets watching the same
    // name share one entry -- never one subscription per widget.
    subscribers: {},

    fastLoopActive: false,

    // Matches libopeninv's TerminalCommands::ParamStream: a fixed
    // Param::PARAM_NUM indexes[10] stack array on the firmware side, shared
    // across stm32-sine/car/island -- a request for more than this many
    // names doesn't just run slower, it silently truncates server-side.
    // This is a real protocol constraint, not a tunable preference.
    streamChunkSize: 10,

    // A small floor on how often a full fast-loop tick can restart, even
    // when every chunk's round trip comes back quickly -- the ESP<->STM
    // link isn't just serving this UI, the STM32 is also running an actual
    // real-time motor control loop, and a truly zero-gap request loop would
    // compete with that for CPU time between requests. Deliberately small
    // (this is a safety floor, not a target refresh rate) -- actual cadence
    // is still overwhelmingly dominated by real round-trip time, especially
    // once a subscriber count needs multiple sequential chunks.
    minCycleDelayMs: 150,

    // name -> value, for a companion range param (e.g. "udcmax") fetched
    // via the fast loop -- see _runFastLoop()'s companion-name gathering.
    // These are real firmware-configured limits (derating thresholds the
    // user set on the Params tab), not spot values that change tick-to-
    // tick, so each one is fetched once and cached here for the rest of the
    // session rather than re-requested every tick. describeParam() (see
    // instruments.js) checks this cache as a fallback alongside
    // paramsCache's own data when it needs a companion min/max.
    _companionValues: {},

    // A name the connected firmware doesn't recognize, or that exists in the
    // slow "json" dump but never comes back via "stream" (firmware-specific,
    // e.g. "uptime" on some devices), would otherwise fail identically every
    // tick forever. These two maps make that self-limiting: _fastFailCounts
    // tracks consecutive misses per name, and past _fastFailThreshold it
    // moves into _fastExcluded and drops off the fast path (still updated by
    // the slow poll, see onSlowPollTick()). In-memory only, resets on reload.
    _fastFailCounts: {},
    _fastExcluded: {},
    _fastFailThreshold: 3,

    /** @brief called by a renderer at widget-mount time.
     * @param name      param/spot-value name as it appears in paramsCache
     * @param callback  function(described) -- described is
     *                  instruments.describeParam()'s output. Called once
     *                  immediately (with whatever's already cached, possibly
     *                  exists:false) and again on every subsequent tick,
     *                  fast or slow depending on the current mode.
     * @return unsubscribe function */
    subscribe: function(name, callback)
    {
        if (!datastore.subscribers[name]) datastore.subscribers[name] = [];
        datastore.subscribers[name].push(callback);
        datastore._recomputeFastMode();

        callback(instruments.describeParam(name));

        return function unsubscribe()
        {
            var subs = datastore.subscribers[name];
            if (!subs) return;
            var idx = subs.indexOf(callback);
            if (idx !== -1) subs.splice(idx, 1);
            if (subs.length === 0) delete datastore.subscribers[name];
            datastore._recomputeFastMode();
        };
    },

    /** @brief one-shot synchronous read against whatever's already cached --
     * for a widget's very first render, before any subscription tick has
     * fired yet. subscribe() above already covers this for the normal case;
     * this exists for callers (e.g. configFields UI previews) that just want
     * a value without maintaining a subscription. */
    get: function(name)
    {
        return instruments.describeParam(name);
    },

    /** @brief re-evaluated on every subscribe/unsubscribe. All-or-nothing in
     * the sense that matters: whether the fast loop runs at all -- not
     * capped by subscriber count any more (see the file-level comment), so
     * every subscriber always rides it once there's at least one, instead
     * of some being fast and others not depending on when they mounted.
     * Deliberately counts every subscribed name, including any already in
     * _fastExcluded -- only the request list _runFastLoop() actually sends
     * is filtered, so a mix of fetchable and excluded names still triggers
     * fast mode for the ones that work. */
    _recomputeFastMode: function()
    {
        var count = Object.keys(datastore.subscribers).length;
        var shouldBeFast = count > 0;
        if (shouldBeFast && !datastore.fastLoopActive) datastore.startFastLoop();
        else if (!shouldBeFast && datastore.fastLoopActive) datastore.stopFastLoop();
    },

    /** @brief hooked from ui.js's finishRefresh(), once per 2s poll cycle,
     * after paramsCache has been refreshed. While fast mode is active this
     * only notifies subscribers of _fastExcluded names -- everything else is
     * already covered by the fast loop, so re-notifying it here would just
     * be redundant (and up to 2s staler than what the fast loop already
     * delivered). An excluded name still gets a fresh value every 2s this
     * way instead of freezing for as long as fast mode stays active. */
    onSlowPollTick: function()
    {
        datastore._pauseAmbientIfReady();
        if (datastore.fastLoopActive && !datastore._fastLoopStarted) datastore._runFastLoop();

        for (var name in datastore.subscribers)
        {
            if (datastore.fastLoopActive && !datastore._fastExcluded[name]) continue;

            var described = instruments.describeParam(name);
            var subs = datastore.subscribers[name];
            for (var i = 0; i < subs.length; i++) subs[i](described);
        }
    },

    startFastLoop: function()
    {
        if (datastore.fastLoopActive) return;
        datastore.fastLoopActive = true;
        datastore._fastLoopStarted = false;
        datastore._fastLoopDelivered = false;
        datastore._pauseAmbientIfReady();
        datastore._runFastLoop();
    },

    // Whether this datastore is the one currently holding the ambient poll
    // paused -- see _pauseAmbientIfReady()'s own comment for why this is no
    // longer unconditional at fast-loop start.
    _ambientPaused: false,

    _fastLoopStarted: false, // true once _runFastLoop() has actually issued a request -- see its own readiness gate
    _fastLoopDelivered: false, // true once this loop's first full tick has actually applied results -- see instruments.js's _checkPriming()

    /** @brief pauses the ambient poll once (and only once) paramsCache
     * actually has real data -- not unconditional at fast-loop start, since
     * every enum-driven widget (Opmode, Status, telltale polarity via
     * _isNeutralLabel()) only has a bare raw number until paramsCache's
     * "json" dump lands at least once; pausing ambient before that could
     * strand every widget on raw/wrong data for as long as Instruments
     * stayed open. Called from both startFastLoop() (paramsCache may
     * already be populated, e.g. arriving from another tab) and
     * onSlowPollTick() (the moment ambient itself catches paramsCache up,
     * which is also what lets _runFastLoop() itself finally proceed --
     * see its own readiness gate). */
    _pauseAmbientIfReady: function()
    {
        if (datastore._ambientPaused || !datastore.fastLoopActive) return;
        if (!paramsCache.getData()) return; // still waiting on the ambient poll's first real cycle
        datastore._ambientPaused = true;
        ui.pauseAutoReload();
        ui.setAutoReloadControlVisible(false);
    },

    stopFastLoop: function()
    {
        if (!datastore.fastLoopActive) return;
        datastore.fastLoopActive = false;
        datastore._fastLoopStarted = false;
        // Mirrors cancelPending()'s reasoning in the other direction: don't
        // leave a still-in-flight request blocking the ambient poll's
        // resumed one behind it. Verb-only match is safe since Plot/
        // favorites-live can't be active at the same time as this (openPage()'s
        // tab guards).
        inverter._cancelMatching(function(cmd) { return cmd.indexOf('stream ') === 0 || cmd.indexOf('get ') === 0; });
        if (datastore._ambientPaused)
        {
            datastore._ambientPaused = false;
            // resumeAutoReload() calls ui.refresh() immediately when auto-reload
            // was on before the fast loop started (the normal case), which
            // reaches onSlowPollTick() on its own -- no separate "catch up now"
            // call needed here. If auto-reload was already off beforehand, this
            // matches toggleFavoritesLive(false)'s same pre-existing behavior:
            // nothing force-refreshes until the user does.
            ui.resumeAutoReload();
            ui.setAutoReloadControlVisible(true);
        }
    },

    /** @brief one full fast-mode tick. Splits every fetchable subscribed
     * name into streamChunkSize-sized groups and fetches each sequentially
     * (never parallel -- the ESP<->STM link is a single command/response
     * channel, and each extra concurrent request is a real ESP8266 resource:
     * a held-open TCP slot). Once every chunk lands, distributes the merged
     * values and reschedules after minCycleDelayMs. */
    _runFastLoop: function()
    {
        var allNames = Object.keys(datastore.subscribers);
        if (!datastore.fastLoopActive || allNames.length === 0)
        {
            datastore.stopFastLoop();
            return;
        }

        // Wait for the ambient poll's first "json" instead of racing it for
        // the shared queue on cold start -- onSlowPollTick() re-kicks this
        // once it lands.
        var data = paramsCache.getData();
        if (!data) return;
        datastore._fastLoopStarted = true;

        // Skip names the slow-poll dump already confirms don't exist at all
        // (a typo'd/stale binding), plus anything already _fastExcluded
        // (exists, but never comes back via "stream" for some firmware-
        // specific reason -- only learnable empirically, hence the counter).
        var names = allNames.filter(function(n) {
            return !datastore._fastExcluded[n] && (!data || data[n] !== undefined);
        });
        if (names.length === 0)
        {
            datastore.stopFastLoop();
            return;
        }

        var chunks = datastore._chunk(names, datastore.streamChunkSize);

        // Ride "uptime" along for free -- keeps the navbar footer from
        // freezing while this loop has the ambient poll paused.
        var uptimeIsExtra = paramsCache.data && paramsCache.data.uptime &&
            !datastore._fastExcluded.uptime && names.indexOf('uptime') === -1;
        if (uptimeIsExtra)
        {
            var lastChunk = chunks[chunks.length - 1];
            if (lastChunk.length < datastore.streamChunkSize) lastChunk.push('uptime');
            else chunks.push(['uptime']);
        }

        // Ride along any companion range/safe-zone params a subscribed
        // widget needs (e.g. "udclim" for udc's scale) -- these otherwise
        // only ever come from the ambient poll's full "json" dump, which
        // this loop pauses for as long as it runs. Real configured limits,
        // not spot values, so each is fetched once per session and cached.
        var companionNames = [];
        for (var ni = 0; ni < names.length; ni++)
        {
            var rangeParams = hints.rangeParamsFor(names[ni]);
            var safeZoneParams = hints.safeZoneParamsFor(names[ni]);
            var candidates = [rangeParams.min, rangeParams.max, safeZoneParams.min, safeZoneParams.max];
            for (var ci = 0; ci < candidates.length; ci++)
            {
                var cname = candidates[ci];
                if (!cname) continue;
                if (names.indexOf(cname) !== -1) continue; // already a real subscription
                if (companionNames.indexOf(cname) !== -1) continue; // already queued this tick
                if (datastore._companionValues[cname] !== undefined) continue; // already cached
                if (datastore._fastExcluded[cname]) continue; // known unfetchable
                companionNames.push(cname);
            }
        }
        if (companionNames.length)
        {
            var lastChunk2 = chunks[chunks.length - 1];
            for (var cj = 0; cj < companionNames.length; cj++)
            {
                if (lastChunk2.length >= datastore.streamChunkSize) { lastChunk2 = []; chunks.push(lastChunk2); }
                lastChunk2.push(companionNames[cj]);
            }
        }

        datastore._runChunk(chunks, 0, {}, uptimeIsExtra, companionNames);
    },

    /** @brief splits array into groups of at most size. */
    _chunk: function(array, size)
    {
        var out = [];
        for (var i = 0; i < array.length; i += size) out.push(array.slice(i, i + size));
        return out;
    },

    /** @brief fetches chunks[idx], merges its reply into `merged`, then
     * recurses to the next chunk. Once every chunk has landed, distributes
     * the fully-merged result (_applyFastResults()) and schedules the next
     * tick. */
    _runChunk: function(chunks, idx, merged, uptimeIsExtra, companionNames)
    {
        if (!datastore.fastLoopActive) return; // stopped mid-flight

        if (idx >= chunks.length)
        {
            datastore._applyFastResults(merged, uptimeIsExtra, companionNames);
            setTimeout(datastore._runFastLoop, datastore.minCycleDelayMs);
            return;
        }

        var chunkNames = chunks[idx];
        inverter.getValues(chunkNames, 1, function(values)
        {
            if (!datastore.fastLoopActive) return; // stopped while this request was in flight

            var gotAnyData = false;
            for (var i = 0; i < chunkNames.length; i++)
            {
                if (values[chunkNames[i]] !== undefined) { gotAnyData = true; break; }
            }

            // Only count a miss toward a name's exclusion threshold when
            // something ELSE in this same chunk came back -- real evidence
            // singling this name out as a genuine per-name incompatibility.
            // A chunk where nothing came back at all is much better
            // explained by a link-wide outage than by every subscribed name
            // suddenly being individually incompatible -- treating it as
            // such risked excluding every name in a small layout at once,
            // which stops the fast loop entirely with nothing left to ever
            // restart it once the link recovers.
            for (var j = 0; j < chunkNames.length; j++)
            {
                var fname = chunkNames[j];
                if (values[fname] !== undefined)
                {
                    datastore._fastFailCounts[fname] = 0;
                    merged[fname] = values[fname];
                }
                else if (gotAnyData)
                {
                    datastore._fastFailCounts[fname] = (datastore._fastFailCounts[fname] || 0) + 1;
                    if (datastore._fastFailCounts[fname] >= datastore._fastFailThreshold && !datastore._fastExcluded[fname])
                    {
                        datastore._fastExcluded[fname] = true;
                        console.warn('[instruments] "' + fname + '" hasn\'t come back from the fast "stream" path after ' +
                            datastore._fastFailThreshold + ' tries -- falling back to the normal 2s poll for it instead ' +
                            'of retrying forever.');
                    }
                }
                // else: nothing in this chunk came back at all -- leave this
                // name's fail count untouched, don't let a link-wide blip
                // count against it.
            }

            // The fast loop's own requests bypass inverter.js's
            // getParamList()/_fetchParamList() entirely -- the only other
            // place that clears the "Connecting.../communication problem"
            // bar and the navbar spinner, and startFastLoop() pauses the
            // ambient poll that normally drives both. A real value here is
            // just as valid proof of a working connection as a "json" poll.
            if (gotAnyData)
            {
                paramsCache.failedFetchCount = 0;
                paramsCache.lastFailureType = null;
                paramsCache.hasConnectedOnce = true;
                ui.hideCommunicationErrorBar();
                var spinner = document.getElementById('spinner-div');
                if (spinner) spinner.style.visibility = 'hidden';
            }

            datastore._runChunk(chunks, idx + 1, merged, uptimeIsExtra, companionNames);
        });
    },

    /** @brief distributes a fully-merged {name: samples[]} result (every
     * chunk's replies combined) to subscribers -- same distribution logic
     * the old single-request _runFastLoop() used to do directly inline.
     * Companion range params (see _runFastLoop()) have no subscribers to
     * notify -- they're cached into _companionValues instead, once, and
     * never re-fetched after that. */
    _applyFastResults: function(merged, uptimeIsExtra, companionNames)
    {
        datastore._fastLoopDelivered = true;
        for (var name in merged)
        {
            if (name === 'uptime' && uptimeIsExtra)
            {
                ui.updateUptimeFromLiveValue(merged.uptime);
                continue;
            }
            if (companionNames && companionNames.indexOf(name) !== -1)
            {
                var samplesC = merged[name];
                datastore._companionValues[name] = samplesC[samplesC.length - 1];
                continue;
            }
            var subs = datastore.subscribers[name];
            if (!subs) continue; // unsubscribed while in flight

            var samples = merged[name];
            var raw = samples[samples.length - 1];
            var described = instruments.describeParam(name, raw);
            for (var i = 0; i < subs.length; i++) subs[i](described);
        }
    }
};
