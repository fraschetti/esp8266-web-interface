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

// Instruments: a configurable, persisted grid of live telemetry widgets
// (value/gauge/vertical gauge/centered-bar/state/status), replacing the old gauges.html
// popup. paramsCache (see inverter.js) remains the source of truth for
// every parameter's value/unit/range/enum -- this file only adds the
// presentation layer paramsCache doesn't carry: semantic hints
// (instruments-hints.js), renderer choice, and layout.
//
// GridStack is a pure layout-mechanics implementation detail -- only this
// file (createWidget/removeWidget/captureLayoutFromGrid/setEditMode) ever
// touches instruments.grid directly. Renderers (instruments-renderers.js)
// and datastore.js have no GridStack awareness at all, so it could be
// swapped later without touching either.
var instruments = {

    initialized: false,       // guards init()/pause()/resume() -- false until the tab has been opened at least once
    grid: null,                // the GridStack instance, once created
    widgets: {},                // widgetId -> { def, contentEl, renderer, unsubscribe }
    editMode: false,
    activeLayoutName: 'Vehicle',
    layouts: null,               // loaded lazily by init(): { layoutName: [ {id,type,x,y,w,h,params}, ... ] }
    storageKey: 'esp8266-instruments-layouts',

    // Set by ui.js's onLoad() when the page loads with a #instruments/Name
    // deep link, before instruments.init() exists to act on it -- see
    // init()'s own comment for where this actually gets consumed.
    pendingDeepLinkLayout: null,

    renderers: {},   // pushed into by instruments-renderers.js: renderers[type] = {label, create, update, destroy, configFields}

    // canvas-gauges draws to a <canvas>, so its color config can't reference
    // CSS at all -- this is the one place that gap gets bridged. Cached per
    // name since getComputedStyle() is a real reflow-adjacent cost and these
    // never change at runtime (no theme toggle exists yet). instruments.css's
    // :root block is the actual source of truth; the fallback here only
    // matters if that stylesheet somehow failed to load.
    _themeColorCache: {},
    getThemeColor: function(name, fallback)
    {
        if (instruments._themeColorCache[name]) return instruments._themeColorCache[name];
        var value = getComputedStyle(document.documentElement).getPropertyValue('--instrument-' + name).trim();
        instruments._themeColorCache[name] = value || fallback;
        return instruments._themeColorCache[name];
    },

    // paramName -> {min, max} for describeParam()'s auto-range fallback --
    // see _autoRange() and the comment in describeParam() itself. In-memory
    // only, for the current session; a fresh page load starts over, same as
    // the old gauges.js did.
    _autoRanges: {},

    /** @brief stable, only-ever-widening min or max for a param with no
     * real firmware-declared range and no hint fallback. Shared across every
     * widget watching this param (keyed by name, not per-widget), so they
     * all agree on the same scale. @param bound 'min' or 'max'. @param guess
     * this call's candidate value, from the same value-relative heuristic
     * describeParam() always used -- only actually applied the first time
     * this name is seen, or if it further widens (never narrows/shifts) the
     * range already established. */
    _autoRange: function(name, bound, guess)
    {
        var r = instruments._autoRanges[name] || (instruments._autoRanges[name] = { min: null, max: null });
        if (r[bound] === null) r[bound] = guess;
        else if (bound === 'min') r[bound] = Math.min(r[bound], guess);
        else r[bound] = Math.max(r[bound], guess);
        return r[bound];
    },

    // Default grid size (columns x rows) for a freshly-added widget of each
    // type, before the user resizes it.
    defaultSize: {
        value: { w: 3, h: 2 },
        gauge: { w: 3, h: 3 },
        centeredbar: { w: 4, h: 2 },
        state: { w: 3, h: 2 },
        status: { w: 2, h: 1 },
        // Narrow and tall -- canvas-gauges' LinearGauge picks vertical vs.
        // horizontal orientation from the width/height it's given, so this
        // default size is what actually makes it render vertically.
        lineargauge: { w: 2, h: 4 }
    },

    // The out-of-the-box 'Vehicle' layout, seeded on first run (no saved
    // localStorage layouts yet). Named for the stm32-sine/stm32-car param
    // set it's built against -- a stationary/non-vehicle inverter (e.g.
    // stm32-island's much smaller param set) would want its own template.
    // Every name/label is checked against docstrings.js or this app's own
    // existing conventions, not guessed -- notably idc ("DC side current,
    // calculated", bidirectional) is the battery current/regen meter, not
    // potnom, which is the throttle/torque command instead. Telltales sit
    // in two rows up top (second row smaller/secondary), Speed/Battery
    // Voltage are the hero gauges, everything else fills in around them --
    // see the array below for the actual current arrangement, freely
    // editable/removable like any seeded widget once opened against real
    // hardware.
    defaultLayoutSeed: [
        { id: 'w-mode',   type: 'state',       x: 0, y: 0, w: 3, h: 1, title: 'Opmode', params: { name: 'opmode', variant: 'default' } },
        { id: 'w-start',  type: 'status',      x: 3, y: 0, w: 2, h: 1, title: 'Start',  params: { name: 'din_start',  variant: 'telltale', color: 'green' } },
        { id: 'w-cruise', type: 'status',      x: 5, y: 0, w: 2, h: 1, title: 'Cruise', params: { name: 'din_cruise', variant: 'telltale', color: 'blue' } },
        { id: 'w-brake',  type: 'status',      x: 7, y: 0, w: 2, h: 1, title: 'Brake',  params: { name: 'din_brake',  variant: 'telltale', color: 'red' } },
        { id: 'w-status', type: 'state',       x: 9, y: 0, w: 3, h: 1, title: 'Status', params: { name: 'status', variant: 'default' } },

        { id: 'w-emcystop', type: 'status', x: 0, y: 1, w: 3, h: 1, title: 'E-Stop',      params: { name: 'din_emcystop', variant: 'telltale', color: 'red' } },
        { id: 'w-ocur',     type: 'status', x: 3, y: 1, w: 3, h: 1, title: 'Overcurrent', params: { name: 'din_ocur',     variant: 'telltale', color: 'red' } },
        { id: 'w-bms',      type: 'status', x: 6, y: 1, w: 3, h: 1, title: 'BMS Fault',   params: { name: 'din_bms',      variant: 'telltale', color: 'red' } },
        { id: 'w-uaux',     type: 'value',  x: 9, y: 1, w: 3, h: 1, title: 'Aux Battery', params: { name: 'uaux' } },

        // Hero row starts right after the telltales -- Last Error/Current
        // Errors are at the bottom instead (see below) so the gauges need no
        // scrolling to reach. Left column (idc/temps/Torque Command/
        // Direction) packs into exactly the same 5 rows Speed/Battery
        // Voltage span, no leftover gap.
        { id: 'w-idc',    type: 'centeredbar', x: 0, y: 2, w: 4, h: 1, title: 'Battery Current', params: { name: 'idc' } },
        { id: 'w-speed',  type: 'gauge',       x: 4, y: 2, w: 4, h: 5, title: 'Speed',            params: { name: 'speed' } },
        { id: 'w-udc',    type: 'lineargauge', x: 8, y: 2, w: 4, h: 5, title: 'Battery Voltage',  params: { name: 'udc' } },
        { id: 'w-tmpm',   type: 'value',       x: 0, y: 3, w: 2, h: 1, title: 'Motor Temp',       params: { name: 'tmpm' } },
        { id: 'w-tmphs',  type: 'value',       x: 2, y: 3, w: 2, h: 1, title: 'Inverter Temp',    params: { name: 'tmphs' } },

        // "Torque Command", not "Throttle" -- potnom is genuinely signed
        // (-100 to 100, negative during regen/braking, per throttle.cpp),
        // which real EV clusters show as one bidirectional power/torque
        // meter. The raw unsigned pedal position is the separate Throttle
        // widget below ("pot").
        { id: 'w-throttle', type: 'centeredbar', x: 0, y: 4, w: 4, h: 2, title: 'Torque Command', params: { name: 'potnom' } },

        // "dir" doesn't exist on current firmware -- docstrings.js: "Older
        // firmware name -- newer firmware reports this as seldir." seldir is
        // the driver's own selection (before dirmode's safety interlock).
        { id: 'w-dir', type: 'state', x: 0, y: 6, w: 4, h: 1, params: { name: 'seldir', variant: 'shifter' } },

        // Mode-aware via the shared throttlemode renderer -- title and (for
        // channel 2) which param actually shows switch on potmode's live
        // value: pot1 is the accelerator pedal except in CAN/CANDual (where
        // it's unused, command comes over CAN); pot2's role genuinely
        // differs by mode (regen dial, 2nd throttle channel, unused, or
        // bidirectional). See that renderer's own comment.
        { id: 'w-pot2',         type: 'throttlemode', x: 0, y: 7, w: 6, h: 1, params: { name: 'pot2', channel: 2 } },
        { id: 'w-throttle-raw', type: 'throttlemode', x: 6, y: 7, w: 6, h: 1, params: { name: 'pot', channel: 1 } },

        // 'value' type, semantic 'fault' (instruments-hints.js) -- a "which
        // error" readout, not an on/off lamp.
        { id: 'w-lasterr', type: 'value', x: 0, y: 8, w: 4, h: 1, title: 'Last Error', params: { name: 'lasterr' } },

        // Not a named param like every other widget here -- reflects the
        // raw "errors" terminal command (PROTOCOL.md), the same source the
        // Dashboard tab's "Inverter messages" box uses. Complementary to
        // Last Error: lasterr is a latched, persists-after-clearing fault
        // memory; this clears the moment the condition actually resolves --
        // see the errorstate renderer for why it polls independently rather
        // than riding the datastore's param-name-based fast loop.
        { id: 'w-errors', type: 'errorstate', x: 4, y: 8, w: 8, h: 1, title: 'Current Errors', params: {} }
    ],

    /** @brief called once from ui.js's initLazyTabContent('instruments'), after
     * GridStack's JS/CSS have been lazy-loaded. */
    init: function()
    {
        instruments.layouts = instruments.loadLayouts();
        if (!instruments.layouts[instruments.activeLayoutName])
        {
            instruments.activeLayoutName = Object.keys(instruments.layouts)[0] || 'Vehicle';
            if (!instruments.layouts[instruments.activeLayoutName]) instruments.layouts[instruments.activeLayoutName] = [];
        }

        // Deep-link support (#instruments/LayoutName) -- see ui.js's
        // onLoad(), which stashes this before instruments.init() has
        // anything to act on yet (layouts aren't loaded until the line
        // above runs, and this whole function only runs once GridStack/
        // canvas-gauges have finished their own async lazy-load). Matched
        // case-insensitively against actual saved layout names, since a
        // hand-typed or bookmarked URL shouldn't have to match
        // capitalization exactly. An unrecognized/stale name just falls
        // through to whatever activeLayoutName already resolved to above,
        // rather than erroring.
        if (instruments.pendingDeepLinkLayout)
        {
            var wanted = instruments.pendingDeepLinkLayout.toLowerCase();
            for (var layoutName in instruments.layouts)
            {
                if (layoutName.toLowerCase() === wanted) { instruments.activeLayoutName = layoutName; break; }
            }
            instruments.pendingDeepLinkLayout = null;
        }

        // Restores the URL to a full deep link (#instruments/Name) once
        // the active layout is actually settled -- openPage()'s own
        // hash-normalization (ui.js) already stripped any "/Name" suffix
        // down to a bare "#instruments" earlier in this same load, since it
        // only knows about the tab name. Harmless if this fires from the
        // normal (non-deep-linked) startup path too -- it just means the
        // address bar reflects whatever layout actually ended up active.
        instruments._updateHashForLayout();

        instruments.grid = GridStack.init({
            cellHeight: 80,
            margin: 5,
            staticGrid: true, // start locked -- "Edit panel" unlocks it, see setEditMode()
            float: true
        }, document.getElementById('instruments-grid'));

        instruments.grid.on('change', instruments._debouncedCapture);

        // Closes an open info-icon popover (see _showInfoTooltip()) on any
        // click that isn't the icon that opened it -- init() only runs
        // once (guarded by instruments.initialized above the caller), so
        // this never double-registers.
        document.addEventListener('click', function(e) {
            if (e.target && e.target.classList && e.target.classList.contains('instrument-info-icon')) return;
            instruments._hideInfoTooltip();
        });

        // A click directly on the grid's own background -- not any widget,
        // not a drag -- exits edit mode. Requested directly after live
        // testing got stuck with no way out of edit mode (a separate bug,
        // now fixed in addWidget() -- see its try/finally comment) but
        // worth keeping regardless as a second, independent way out that
        // doesn't depend on the "Done editing" button being reachable.
        // e.target === gridEl (not some descendant) is what distinguishes
        // "clicked empty space" from "clicked/dragged a widget" -- GridStack
        // itself already tells drags apart from plain clicks, so this only
        // ever fires for a genuine click.
        var gridEl = document.getElementById('instruments-grid');
        if (gridEl)
        {
            gridEl.addEventListener('click', function(e) {
                if (e.target === gridEl && instruments.editMode) instruments.setEditMode(false);
            });
        }

        instruments._updatePanelName();
        instruments._loadActiveLayoutIntoGrid();
        instruments.initialized = true;
    },

    /** @brief stops every fast-poll subscription this tab owns -- called from
     * ui.js's openPage() guard when navigating away. Leaves the GridStack DOM
     * and widget definitions intact so returning doesn't need to rebuild. */
    pause: function()
    {
        // The info-icon popover (see _showInfoTooltip()) is appended to
        // <body>, not to anything inside #instruments -- so nothing about
        // switching tabs would otherwise touch it. Left open, it would
        // keep floating on screen, overlaying whatever tab the user
        // navigates to next, pointing at an icon that isn't even visible
        // any more.
        instruments._hideInfoTooltip();

        for (var id in instruments.widgets)
        {
            var w = instruments.widgets[id];
            if (w.unsubscribe) w.unsubscribe();
            w.unsubscribe = null;
            // A renderer with extra state beyond the single standard
            // subscription above (e.g. throttlemode's own potmode/potnom
            // subscriptions, errorstate's own polling timer) declares an
            // optional pause(handle) hook to release that too -- otherwise
            // that state (and its requests) outlives navigating away from
            // the tab entirely.
            if (w.renderer.pause) w.renderer.pause(w.handle);
        }
    },

    /** @brief re-subscribes every existing widget -- called when re-entering
     * the tab after pause(). */
    resume: function()
    {
        for (var id in instruments.widgets)
        {
            var w = instruments.widgets[id];
            if (!w.unsubscribe) instruments._subscribeWidget(id);
            if (w.renderer.resume) w.renderer.resume(w.handle);
        }
    },

    // ------------------------------------------------------------------
    // Param-metadata adapter
    // ------------------------------------------------------------------

    /** @brief two-source companion-value lookup shared by range/safe-zone
     * resolution below: paramsCache's own data (the ambient poll's full
     * "json" dump, when it's actually run) first, then datastore's
     * _companionValues cache (the fast loop's own direct fetch of these
     * same names -- see instruments-datastore.js's _runFastLoop(), needed
     * since the ambient poll may stay paused for as long as Instruments'
     * fast loop is running). Returns undefined if neither source has it. */
    _lookupCompanionValue: function(name, data)
    {
        if (!name) return undefined;
        if (data && data[name] && typeof data[name].value === 'number') return data[name].value;
        if (typeof datastore._companionValues[name] === 'number') return datastore._companionValues[name];
        return undefined;
    },

    /** @brief resolves a widget's real name/entry against paramsCache,
     * falling back to a known rename alias (instruments-hints.js's
     * paramAliasGroups) only when the originally-configured name doesn't
     * exist on the connected device -- e.g. a widget bound to "dir" still
     * works against firmware that only reports "seldir". An aliased param
     * always comes from the slow poll's cached entry (rawOverride is keyed
     * by the literal originally-requested name, so it never applies to an
     * aliased read) -- still correct, just not sub-second-fast. */
    _resolveEntry: function(name, data)
    {
        var entry = data ? data[name] : undefined;
        var resolvedName = name;
        if (!entry && data)
        {
            var aliases = hints.aliasesFor(name);
            for (var i = 0; i < aliases.length; i++)
            {
                if (data[aliases[i]] !== undefined) { resolvedName = aliases[i]; entry = data[aliases[i]]; break; }
            }
        }
        return { resolvedName: resolvedName, entry: entry, entryExists: !!entry };
    },

    /** @brief min/max precedence cascade: paramsCache's own real minimum/
     * maximum (only Params reliably carry these -- most Spot Values don't,
     * including "speed") > a real companion limit param this firmware
     * separately declares (rangeCompanionParams, e.g. idcmax/idcmin for
     * idc) > a formula derived from companion params (e.g. speed's max rpm
     * = 60*fmax/respolepairs) > a hint's fallback > a device-reported "%"
     * unit (unambiguous 0-100) > a stable, only-ever-widening guess seeded
     * from the first value seen (_autoRange() -- a genuine guess, not a
     * real limit; callers that care about the distinction should treat
     * gauge zones/redlines built from it as decorative, not authoritative).
     *
     * Deliberately NOT recomputed fresh from the live value on every call --
     * describeParam() runs on every poll tick, and a gauge whose min/max
     * shifts every tick redraws its entire face constantly, making it
     * unreadable. _autoRange() only ever widens a *persistent* range per
     * param name instead, so every widget watching the same param shares
     * one stable range. */
    _resolveRange: function(resolvedName, entry, entryExists, raw, unit, defaults, data)
    {
        var rangeParams = hints.rangeParamsFor(resolvedName);
        var companionMinVal = instruments._lookupCompanionValue(rangeParams.min, data);
        var companionMaxVal = instruments._lookupCompanionValue(rangeParams.max, data);
        // Optional scale factor (see udc's rangeCompanionParams entry) --
        // e.g. a pragmatic "half of udcmin" floor, when there's no
        // confirmed hard-limit param to use directly the way udclim is for
        // the ceiling.
        if (typeof companionMinVal === 'number' && typeof rangeParams.minScale === 'number') companionMinVal *= rangeParams.minScale;
        if (typeof companionMaxVal === 'number' && typeof rangeParams.maxScale === 'number') companionMaxVal *= rangeParams.maxScale;

        // Formula-based companion -- only used when a plain single-name
        // "max" above didn't already resolve, and only when every input it
        // needs is actually available (never partially applies a formula).
        if (typeof companionMaxVal !== 'number' && rangeParams.maxFrom && typeof rangeParams.maxFormula === 'function')
        {
            var formulaVals = {};
            var formulaOk = true;
            for (var i = 0; i < rangeParams.maxFrom.length; i++)
            {
                var fval = instruments._lookupCompanionValue(rangeParams.maxFrom[i], data);
                if (typeof fval !== 'number') { formulaOk = false; break; }
                formulaVals[rangeParams.maxFrom[i]] = fval;
            }
            if (formulaOk) companionMaxVal = rangeParams.maxFormula(formulaVals);
        }

        var min, max;
        if (entryExists && entry.minimum !== undefined) min = entry.minimum;
        else if (typeof companionMinVal === 'number') min = companionMinVal;
        else if (defaults.minFallback !== undefined) min = defaults.minFallback;
        else if (unit === '%') min = 0;
        else if (typeof raw === 'number') min = instruments._autoRange(resolvedName, 'min', Math.floor(Math.min(raw * 0.7, raw)));
        else min = 0;

        if (entryExists && entry.maximum !== undefined) max = entry.maximum;
        else if (typeof companionMaxVal === 'number') max = companionMaxVal;
        else if (defaults.maxFallback !== undefined) max = defaults.maxFallback;
        else if (unit === '%') max = 100;
        else if (typeof raw === 'number') max = instruments._autoRange(resolvedName, 'max', Math.max(Math.ceil(raw * 1.5), raw + 1));
        else max = 100;

        return { min: min, max: max };
    },

    /** @brief real "safe operating window" boundaries WITHIN [min,max]
     * above -- e.g. udcmin/udcmax for udc -- distinct from min/max itself
     * (the widget's overall scale, e.g. udc's real hard ceiling udclim).
     * See instruments-hints.js's safeZoneCompanionParams for why these are
     * kept separate from the range companions above. */
    _resolveSafeZone: function(resolvedName, data)
    {
        var safeZoneParams = hints.safeZoneParamsFor(resolvedName);
        return {
            safeMin: instruments._lookupCompanionValue(safeZoneParams.min, data),
            safeMax: instruments._lookupCompanionValue(safeZoneParams.max, data)
        };
    },

    /** @brief the one place paramsCache's raw shape, instruments-hints.js,
     * and docstrings.js merge into what renderers/datastore actually consume.
     * Renderers must only ever read this -- never paramsCache or the hints
     * table directly -- so a name paramsCache doesn't currently have degrades
     * to exists:false instead of throwing, and hint-table changes can't
     * break renderer code.
     * @param name         param/spot-value name
     * @param rawOverride  when provided (the fast loop's freshly-fetched
     *                     sample), used instead of paramsCache's own
     *                     (possibly up to 2s stale) cached value -- structural
     *                     fields (unit/min/max/enums/category) still come
     *                     from paramsCache either way, since those don't
     *                     change tick-to-tick. */
    describeParam: function(name, rawOverride)
    {
        var data = paramsCache.getData();
        var resolved = instruments._resolveEntry(name, data);
        var resolvedName = resolved.resolvedName, entry = resolved.entry, entryExists = resolved.entryExists;

        // exists is a different question from entryExists (paramsCache has
        // full metadata: unit/min/max/enums/category/isparam) -- a fresh
        // rawOverride from the fast loop is itself valid evidence a value
        // exists, even before the ambient poll has ever completed. Deciding
        // "exists" from paramsCache alone left every widget on its "not
        // available" placeholder whenever the fast loop's first reply beat
        // the ambient poll's first cycle, despite already having real data.
        var exists = entryExists || rawOverride !== undefined;
        var hint = hints.lookup(resolvedName);
        var defaults = (hint && hint.defaults) || {};

        var raw = (rawOverride !== undefined) ? rawOverride : (entryExists ? entry.value : undefined);
        var enums = entryExists ? (entry.enums || null) : null;
        var isBitmask = enums ? ui.isBitmaskEnum(enums) : false;
        var value = (enums && raw !== undefined) ? paramsCache.resolveEnumLabel(resolvedName, raw) : raw;
        var unit = enums ? '' : (entryExists ? entry.unit : (defaults.unitFallback || ''));

        var range = instruments._resolveRange(resolvedName, entry, entryExists, raw, unit, defaults, data);
        var safeZone = instruments._resolveSafeZone(resolvedName, data);

        return {
            name: resolvedName,
            value: value,
            raw: raw,
            unit: unit,
            min: range.min,
            max: range.max,
            safeMin: safeZone.safeMin,
            safeMax: safeZone.safeMax,
            enums: enums,
            isBitmask: isBitmask,
            isparam: entryExists ? !!entry.isparam : false,
            category: entryExists ? entry.category : '',
            docstring: entryExists ? docstrings.get(resolvedName) : '',
            semantic: hint ? hint.semantic : null,
            suggestedRenderer: defaults.suggestedRenderer || null,
            exists: exists
        };
    },

    /** @brief generic renderer-type default when no hint (or an overridden
     * one) applies -- shape-based, not name-based, so it's meaningful for
     * any param regardless of whether instrument-hints.js recognizes it. */
    suggestRendererFor: function(described)
    {
        if (described.suggestedRenderer) return described.suggestedRenderer;
        if (described.enums)
        {
            if (described.isBitmask) return 'status'; // per-bit binding, see status renderer's configFields
            var keyCount = Object.keys(described.enums).length;
            return keyCount <= 2 ? 'status' : 'state';
        }
        return 'value';
    },

    /** @brief consistent numeric display -- always exactly `decimals` places
     * (default 2, e.g. "1.00", not "1"), never fewer. Letting a
     * conveniently-whole-numbered sample print with zero decimals made the
     * digit count visibly jump tick to tick -- fixed width beats fewer
     * characters.
     * @param decimals optional override -- 0 for a value that's genuinely
     * integer at the source (e.g. Speed; see throttlemode's own comment for
     * a param that's integer in one live mode and float in another). */
    formatNumber: function(n, decimals)
    {
        if (typeof n !== 'number' || !isFinite(n)) return String(n);
        return n.toFixed(typeof decimals === 'number' ? decimals : 2);
    },

    /** @brief def.title override, or the raw param name if unset -- the
     * derivation both _buildTitle() and the telltale/shifter renderer
     * variants need (they show this same text as their primary content
     * instead of a separate caption -- see those renderers' own comments
     * for why). */
    _displayTitle: function(def)
    {
        if (def.title && String(def.title).trim()) return String(def.title).trim();
        return instruments._prettifyName(def.params.name);
    },

    /** @brief cosmetic fallback for when no explicit title override exists
     * -- a raw firmware field name like "din_start" or "tmpm" is an
     * implementation detail, not something an instrument panel should ever
     * show. Strips common digital/analog-IO prefixes, turns underscores into
     * spaces, and title-cases the result ("din_start" -> "Start",
     * "tmphs" -> "Tmphs"). Not a substitute for a real override -- it has no
     * way to know "tmphs" means "heatsink temperature" -- just a better
     * default than the raw name for the common case of a widget nobody's
     * bothered to rename yet. */
    _prettifyName: function(name)
    {
        var s = String(name).replace(/^(din_|ain_|dout_|aout_)/i, '').replace(/_/g, ' ').trim();
        if (!s) s = String(name);
        return s.replace(/\S+/g, function(word) {
            return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
        });
    },

    /** @brief shared widget-title builder -- every renderer must call this
     * (previously Gauge/Vertical Gauge didn't, relying on canvas-gauges' own
     * much smaller internal title instead, which is why titles looked
     * inconsistent -- present on some widget types, easy to miss on others).
     * @param def        the widget definition -- def.title, if set (via the
     *                   "Add instrument" form's Title field), overrides the raw
     *                   param name, e.g. "din_start" -> "Start". Falsy/unset
     *                   falls back to the raw name.
     * @param described  this widget's current describeParam() output --
     *                   used to seed the info icon's tooltip (see
     *                   _createInfoIcon()/_refreshInfoIcon()). Callers must
     *                   also call _refreshInfoIcon(titleEl._infoIcon,
     *                   described) from their own update(), since the raw
     *                   value (and which enum-help entry applies) changes
     *                   every tick, unlike the title text itself. */
    _buildTitle: function(def, described)
    {
        var displayTitle = instruments._displayTitle(def);
        var title = document.createElement('div');
        title.className = 'instrument-title';
        title.appendChild(document.createTextNode(displayTitle));

        var info = instruments._createInfoIcon(described);
        title.appendChild(info);
        title._infoIcon = info;

        return title;
    },

    /** @brief a small, explicitly clickable/tappable info icon -- always
     * present, not just when a docstring exists, since the raw param
     * name/value it shows (see _refreshInfoIcon()) is always meaningful for
     * a bench-diagnostic tool even without hand-written prose. Deliberately
     * NOT this app's usual hover-only .tooltip/.tooltiptext (style.css):
     * that mechanism doesn't work on touch at all, and as a descendant of
     * .instrument-widget's overflow:hidden it would get silently clipped
     * regardless of hover -- which is exactly what was happening (no
     * visible tooltip anywhere, even on widgets with real docstrings). This
     * instead opens a single shared popover appended to <body> (see
     * _showInfoTooltip()/_hideInfoTooltip()) so it's never clipped by
     * whatever widget triggered it, and works via a real click/tap as well
     * as desktop hover (native title attribute). */
    _createInfoIcon: function(described)
    {
        var info = document.createElement('span');
        info.className = 'instrument-info-icon';
        info.textContent = 'i';
        info.addEventListener('click', function(e) {
            e.stopPropagation();
            if (instruments._tooltipOwner === info) instruments._hideInfoTooltip();
            else instruments._showInfoTooltip(info, info._tooltipText || '');
        });
        instruments._refreshInfoIcon(info, described);
        return info;
    },

    /** @brief rebuilds an info icon's tooltip text from the latest
     * describeParam() output -- called once at creation and again on every
     * update() tick. Two lines, always: a description line (the current
     * value's enum-specific help text via docstrings.getEnumHelp() -- e.g.
     * what "WaitStart" actually means for status -- and/or the param's
     * general docstring, combined into one line if both exist), then the
     * raw param name/value itself on its own line underneath (always shown,
     * even with no description at all -- e.g. "status = 256"), per direct
     * request: a bench tool should always be able to show what it's
     * actually reading, not just a human label for it, and the two kinds of
     * information (prose vs. raw data) shouldn't run together. If this
     * icon's popover happens to be open right now, refreshes what's on
     * screen too -- otherwise a popover left open during a live-updating
     * value would go stale. */
    _refreshInfoIcon: function(info, described)
    {
        var descriptionParts = [];
        if (described.enums && described.raw !== undefined && described.raw !== null)
        {
            var help = docstrings.getEnumHelp(described.name, Number(described.raw), String(described.value));
            if (help) descriptionParts.push(help);
        }
        if (described.docstring) descriptionParts.push(described.docstring);

        var rawLine = described.exists
            ? described.name + ' = ' + (typeof described.raw === 'number' ? instruments.formatNumber(described.raw) : String(described.raw))
            : described.name + ': not reported by this device';

        // Explains the boundary numbers a gauge's ticks/zones are drawn
        // from, in the tooltip rather than on the gauge face itself (too
        // busy). Generic via _zonesFor(), so it applies to any widget with a
        // defined safe zone (Battery Voltage's udcmin/udcmax, Aux Battery's
        // fraction zone, Motor/Inverter Temp's 'temperature' zone), not a
        // hardcoded case.
        var lines = [];
        if (descriptionParts.length) lines.push(descriptionParts.join(' '));
        var rangeText = instruments._safeRangeText(described);
        if (rangeText) lines.push(rangeText);
        lines.push(rawLine);

        var text = lines.join('\n');
        info.title = text;
        info._tooltipText = text;

        if (instruments._tooltipOwner === info) instruments._showInfoTooltip(info, text);
    },

    /** @brief "Healthy range: X-Y unit" describing _zonesFor()'s 'safe'
     * zone(s) in real values (not fractions) -- see _refreshInfoIcon().
     * Null if this widget has no zones, or its zones don't actually mark a
     * 'safe' subrange (e.g. 'bidirectional' semantic has none at all). */
    _safeRangeText: function(described)
    {
        var zones = instruments._zonesFor(described);
        if (!zones || !isFinite(described.min) || !isFinite(described.max) || described.max <= described.min) return null;

        var safeZones = zones.filter(function(z) { return z[3] === 'safe'; });
        if (!safeZones.length) return null;

        var span = described.max - described.min;
        var lo = described.min + span * safeZones[0][0];
        var hi = described.min + span * safeZones[safeZones.length - 1][1];
        var unit = described.unit ? ' ' + described.unit : '';
        return 'Healthy range: ' + instruments.formatNumber(lo) + '–' + instruments.formatNumber(hi) + unit;
    },

    _tooltipEl: null,
    _tooltipOwner: null,

    /** @brief shows tooltip text in a single shared popover, positioned
     * against iconEl's actual on-screen position -- reused across every
     * widget rather than one popover element per widget. */
    _showInfoTooltip: function(iconEl, text)
    {
        if (!instruments._tooltipEl)
        {
            instruments._tooltipEl = document.createElement('div');
            instruments._tooltipEl.className = 'instrument-info-popover';
            document.body.appendChild(instruments._tooltipEl);
        }
        var pop = instruments._tooltipEl;
        pop.textContent = text;
        pop.style.display = 'block';

        var iconRect = iconEl.getBoundingClientRect();
        var popRect = pop.getBoundingClientRect();
        var left = Math.min(Math.max(4, iconRect.left), window.innerWidth - popRect.width - 4);
        var top = iconRect.bottom + 6;
        if (top + popRect.height > window.innerHeight - 4) top = iconRect.top - popRect.height - 6;
        pop.style.left = left + 'px';
        pop.style.top = top + 'px';

        instruments._tooltipOwner = iconEl;
    },

    _hideInfoTooltip: function()
    {
        if (instruments._tooltipEl) instruments._tooltipEl.style.display = 'none';
        instruments._tooltipOwner = null;
    },

    /** @brief resolves the zone tuples a widget should use -- prefers real
     * companion-param safe-zone boundaries (e.g. udcmin/udcmax for udc; see
     * instruments-hints.js's safeZoneCompanionParams) over the generic
     * fraction-based semanticStyles table when both bounds are actually
     * available, since a real firmware-configured threshold is authoritative
     * where a semantic's fixed fraction is only ever a reasonable guess.
     * Shape matches semanticStyles' own zone tuples either way: [fromFrac,
     * toFrac, cssColor, severity]. Shared by styleFor() (gauge highlight
     * arcs) and _zoneSeverity() (plain-text severity) so the two can never
     * disagree about where the boundaries actually are. */
    _zonesFor: function(described)
    {
        if (typeof described.safeMin === 'number' && typeof described.safeMax === 'number' &&
            isFinite(described.min) && isFinite(described.max) && described.max > described.min)
        {
            var span = described.max - described.min;
            var minFrac = Math.max(0, Math.min(1, (described.safeMin - described.min) / span));
            var maxFrac = Math.max(0, Math.min(1, (described.safeMax - described.min) / span));
            var zones = [];
            if (minFrac > 0) zones.push([0, minFrac, 'rgba(255,59,59,.35)', 'danger']);
            zones.push([minFrac, maxFrac, 'rgba(31,191,117,.2)', 'safe']);
            if (maxFrac < 1) zones.push([maxFrac, 1, 'rgba(255,59,59,.35)', 'danger']);
            return zones;
        }
        var style = (described.semantic && semanticStyles[described.semantic]) || semanticStyles['default'];
        return style.zones;
    },

    /** @brief accent color + optional highlight zones for a gauge-family
     * renderer (Gauge, Vertical Gauge), driven by _zonesFor() (see its own
     * comment for the real-threshold-vs-semantic-fraction precedence).
     * Zones are fractions of [0,1] and converted here to actual highlight
     * values against this specific widget's min/max. Always returns a
     * usable style (falls back to a plain cyan accent, no zones) -- like
     * every other hints-table lookup, an unmatched semantic is normal, not
     * an error. */
    styleFor: function(described)
    {
        var style = (described.semantic && semanticStyles[described.semantic]) || semanticStyles['default'];
        var zones = instruments._zonesFor(described);
        var highlights = null;
        if (zones && isFinite(described.min) && isFinite(described.max) && described.max > described.min)
        {
            var span = described.max - described.min;
            highlights = zones.map(function(z) {
                return { from: described.min + span * z[0], to: described.min + span * z[1], color: z[2] };
            });
        }
        return { accent: style.accent, highlights: highlights };
    },

    /** @brief which zone (if any) the current value falls into, by
     * _zonesFor()'s severity-labeled zones -- used by the Value renderer to
     * dim/brighten a plain text readout the same "quiet unless interesting"
     * way a gauge's highlight arc already does visually. @return 'safe'/
     * 'warning'/'danger', or null if this widget has no zones, no real
     * min/max yet, or raw isn't a plain number (nothing to compare against
     * a range). */
    _zoneSeverity: function(described)
    {
        var zones = instruments._zonesFor(described);
        if (!zones || typeof described.raw !== 'number') return null;
        if (!isFinite(described.min) || !isFinite(described.max) || described.max <= described.min) return null;

        var frac = Math.max(0, Math.min(1, (described.raw - described.min) / (described.max - described.min)));
        for (var i = 0; i < zones.length; i++)
        {
            var z = zones[i];
            if (frac >= z[0] && frac <= z[1]) return z[3] || null;
        }
        return null;
    },

    /** @brief returns `described` as-is, or a shallow copy with safeMin/
     * safeMax overridden, in priority order: (1) this widget's own
     * def.params.safeMin/safeMax (see the Value renderer's configFields),
     * (2) whatever describeParam() already resolved from a real firmware
     * companion (e.g. udcmin/udcmax), (3) hints.safeZoneDefaultFor() for
     * semantics with no firmware companion at all (currently just
     * auxvoltage). Lets a per-widget/semantic override feed the same
     * real-threshold branch of _zonesFor() a firmware companion would. */
    _withEffectiveSafeZone: function(described, def)
    {
        var params = def && def.params;
        var overrideMin = params && params.safeMin !== undefined && params.safeMin !== '' ? Number(params.safeMin) : undefined;
        var overrideMax = params && params.safeMax !== undefined && params.safeMax !== '' ? Number(params.safeMax) : undefined;
        var safeMin = !isNaN(overrideMin) && overrideMin !== undefined ? overrideMin : described.safeMin;
        var safeMax = !isNaN(overrideMax) && overrideMax !== undefined ? overrideMax : described.safeMax;

        if (typeof safeMin !== 'number' || typeof safeMax !== 'number')
        {
            var fallback = hints.safeZoneDefaultFor(described.semantic);
            if (fallback)
            {
                if (typeof safeMin !== 'number') safeMin = fallback.safeMin;
                if (typeof safeMax !== 'number') safeMax = fallback.safeMax;
            }
        }

        if (safeMin === described.safeMin && safeMax === described.safeMax) return described;
        var copy = {};
        for (var k in described) copy[k] = described[k];
        copy.safeMin = safeMin;
        copy.safeMax = safeMax;
        return copy;
    },

    /** @brief whether a semantic:'fault' described value represents an
     * actually-active fault right now, vs. a "nothing wrong" sentinel --
     * used by the Value renderer to decide whether to visually call a widget
     * out (see instruments-renderers.js and the "lit only when interesting"
     * dashboard principle behind it). An enum'd field (the common case for
     * something like "lasterr") is judged by its own zero-key, same pattern
     * the Boolean/Status renderer already uses; a plain number is non-zero;
     * plain text is judged against a small set of common "no fault" spellings
     * since firmware isn't guaranteed to report an enum here at all. */
    _isFaultActive: function(described)
    {
        if (!described.exists || described.raw === undefined || described.raw === null) return false;
        if (typeof described.raw === 'number' && !described.enums) return described.raw !== 0;
        return !instruments._isNeutralLabel(described.value);
    },

    /** @brief whether a resolved enum/text label reads as "nothing to see
     * here" (off/ok/none/...) vs. an actual named state worth calling out.
     * Deliberately does NOT assume "the enum's 0 key = neutral" -- live
     * testing found real firmware fields where that's backwards (e.g.
     * din_emcystop/din_ocur's enum is "0=Error, 1=Ok, 2=na": 0 is the fault,
     * not the neutral state -- confirmed against the actual pin
     * configuration in stm32-sine's digio_prj.h: emcystop_in/ocur_in are
     * pulled up, so they read Ok=1 at rest and drop to Error=0 when the
     * safety loop trips or a wire comes loose). Resolving by the label's own
     * text instead handles both conventions (and din_bms's opposite "0=Off,
     * 1=On" pull-down convention, where 1 genuinely is the active state)
     * without needing to special-case either. Used by both this and the
     * Boolean/Status renderer's telltale/badge on/off logic. */
    _isNeutralLabel: function(text)
    {
        var t = String(text).trim().toLowerCase();
        return t === '' || ['off', 'ok', 'none', 'normal', 'no', 'na', 'n/a', 'ready', 'idle'].indexOf(t) !== -1;
    },

    /** @brief formats a single gauge tick-label value -- plain integer/
     * decimal under 1000 (a 0-100 gauge, or even a several-hundred-rpm
     * range, just shows its numbers as-is), abbreviated with a k/M suffix
     * at 1000+ (e.g. "8k" for an 8000 rpm tick) since spelling out every
     * digit on a large-range gauge face gets cluttered and harder to read
     * at a glance than a real tachometer's "x1000" convention. This is
     * dynamic per-gauge (based on that gauge's own actual range), not a
     * blanket policy applied regardless of scale -- a small-range gauge
     * keeps plain numbers.
     * @param isIntegerSemantic see the Gauge renderer's own comment (speed
     * is genuinely integer at the source) -- forces a whole-number label
     * ("0", "12k") instead of formatNumber()'s default 2 decimals: a value
     * that can never carry fractional precision doesn't need a fake ".00". */
    _formatTickLabel: function(n, isIntegerSemantic)
    {
        var abs = Math.abs(n);
        if (abs >= 1000000) return (n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1) + 'M';
        if (abs >= 1000) return (n / 1000).toFixed(n % 1000 === 0 ? 0 : 1) + 'k';
        return isIntegerSemantic ? String(Math.round(n)) : instruments.formatNumber(n);
    },

    /** @brief evenly-spaced tick labels for a gauge's majorTicks -- min/max
     * come from describeParam(), which may itself be a fallback guess rather
     * than a real firmware-declared range, so this just needs to look
     * reasonable, not be exact. Returns formatted label strings (see
     * _formatTickLabel()) rather than raw numbers -- canvas-gauges positions
     * each tick by its index along [min,max], not by parsing the label
     * text, so swapping in an abbreviated string doesn't affect placement. */
    _niceTicks: function(min, max, count, isIntegerSemantic)
    {
        count = count || 5;
        if (!isFinite(min) || !isFinite(max) || max <= min) return [instruments._formatTickLabel(min, isIntegerSemantic), instruments._formatTickLabel(max, isIntegerSemantic)];
        var ticks = [];
        var step = (max - min) / (count - 1);
        for (var i = 0; i < count; i++)
        {
            var v = Math.round((min + step * i) * 100) / 100;
            ticks.push(instruments._formatTickLabel(v, isIntegerSemantic));
        }
        return ticks;
    },

    // ------------------------------------------------------------------
    // Widget lifecycle
    // ------------------------------------------------------------------

    /** @brief create one widget from a definition and mount it into a
     * GridStack cell. Called both when loading a saved layout and from the
     * "Add instrument" flow.
     * @param def { id, type, x, y, w, h, params: {name, variant, bit} } */
    createWidget: function(def)
    {
        var renderer = instruments.renderers[def.type];
        if (!renderer)
        {
            console.error('[instruments] unknown renderer type: ' + def.type);
            return;
        }

        var gridOpts = { id: def.id, w: def.w, h: def.h };
        if (def.x !== undefined) gridOpts.x = def.x;
        if (def.y !== undefined) gridOpts.y = def.y;
        else gridOpts.autoPosition = true;

        var el = instruments.grid.addWidget(gridOpts);
        var contentEl = el.querySelector('.grid-stack-item-content');
        contentEl.classList.add('instrument-widget');

        var editBtn = document.createElement('button');
        editBtn.className = 'instrument-widget-edit';
        editBtn.type = 'button';
        editBtn.title = 'Edit instrument';
        editBtn.textContent = '✎'; // pencil
        editBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            instruments.editWidget(def.id);
        });
        contentEl.appendChild(editBtn);

        var removeBtn = document.createElement('button');
        removeBtn.className = 'instrument-widget-remove';
        removeBtn.type = 'button';
        removeBtn.title = 'Remove instrument';
        removeBtn.textContent = '×';
        removeBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            instruments.removeWidget(def.id);
        });
        contentEl.appendChild(removeBtn);

        var bodyEl = document.createElement('div');
        bodyEl.className = 'instrument-widget-body';
        contentEl.appendChild(bodyEl);

        var handle = renderer.create(bodyEl, def);

        instruments.widgets[def.id] = { def: def, el: el, contentEl: contentEl, renderer: renderer, handle: handle, unsubscribe: null };
        instruments._subscribeWidget(def.id);
    },

    _subscribeWidget: function(id)
    {
        var w = instruments.widgets[id];
        if (!w) return;
        var paramName = w.def.params && w.def.params.name;
        if (!paramName) return;

        // No per-widget fast/slow choice -- datastore decides automatically,
        // for every current subscriber at once, based on how many distinct
        // names are needed right now (see instruments-datastore.js).
        w.unsubscribe = datastore.subscribe(paramName, function(described) {
            w.renderer.update(w.handle, described, w.def);
            instruments._checkPriming();
        });
    },

    /** @brief unsubscribes/destroys/un-mounts widget `id` without touching
     * the persisted layout array -- shared by removeWidget() (which then
     * drops the entry) and editWidget()'s submit handler (which then
     * recreates it in place with the same id/position). */
    _teardownWidget: function(id)
    {
        var w = instruments.widgets[id];
        if (!w) return;
        // Same reasoning as pause() -- an open tooltip could be pointing at
        // this exact widget's info icon, which is about to stop existing.
        instruments._hideInfoTooltip();
        if (w.unsubscribe) w.unsubscribe();
        if (w.renderer.destroy) w.renderer.destroy(w.handle);
        instruments.grid.removeWidget(w.el);
        delete instruments.widgets[id];
    },

    removeWidget: function(id)
    {
        if (!instruments.widgets[id]) return;
        instruments._teardownWidget(id);

        // Must actually drop this id from the persisted layout array, not
        // just re-capture geometry -- captureLayoutFromGrid() only updates
        // x/y/w/h of entries GridStack still knows about; an id it no longer
        // has would just be silently skipped and linger in storage forever,
        // reappearing on the next reload.
        var defs = instruments.layouts[instruments.activeLayoutName];
        if (defs)
        {
            var idx = -1;
            for (var i = 0; i < defs.length; i++) if (defs[i].id === id) { idx = i; break; }
            if (idx !== -1) defs.splice(idx, 1);
        }
        instruments.saveLayouts();
    },

    _clearGrid: function()
    {
        // Same reasoning as pause()/removeWidget() -- every widget below is
        // about to be torn down, including whichever one an open tooltip
        // might currently be pointing at.
        instruments._hideInfoTooltip();

        for (var id in instruments.widgets)
        {
            var w = instruments.widgets[id];
            if (w.unsubscribe) w.unsubscribe();
            if (w.renderer.destroy) w.renderer.destroy(w.handle);
        }
        instruments.widgets = {};
        instruments.grid.removeAll();
    },

    _loadActiveLayoutIntoGrid: function()
    {
        instruments._clearGrid();
        var overlay = document.getElementById('instruments-priming');
        if (overlay) overlay.hidden = false;
        var defs = instruments.layouts[instruments.activeLayoutName] || [];
        for (var i = 0; i < defs.length; i++) instruments.createWidget(defs[i]);
        // Covers an empty layout, or a fully-synchronous resolve from
        // already-cached data -- _checkPriming() otherwise only runs from
        // inside a widget's own subscribe callback.
        instruments._checkPriming();
    },

    /** @brief hides #instruments-priming once startup has actually finished
     * -- paramsCache has its first dump AND (if the fast loop is running at
     * all) it's delivered its first tick. Keyed off that overall progress,
     * not "every widget has real data": a single widget bound to a name
     * that never resolves (stale/misconfigured binding, a param this
     * firmware doesn't have) would otherwise leave this stuck forever
     * waiting on one dead widget while everything else is fine. */
    _checkPriming: function()
    {
        var overlay = document.getElementById('instruments-priming');
        if (!overlay || overlay.hidden) return;
        if (!paramsCache.getData()) return;
        if (datastore.fastLoopActive && !datastore._fastLoopDelivered) return;
        overlay.hidden = true;
    },

    // ------------------------------------------------------------------
    // Layout persistence
    // ------------------------------------------------------------------

    _debouncedCapture: function()
    {
        clearTimeout(instruments._captureTimer);
        instruments._captureTimer = setTimeout(instruments.captureLayoutFromGrid, 300);
    },
    _captureTimer: 0,

    /** @brief reads GridStack's current x/y/w/h for every cell and merges it
     * back into the active layout's saved definitions (matched by id), then
     * persists. Widget type/params are untouched -- GridStack only knows
     * about geometry. */
    captureLayoutFromGrid: function()
    {
        if (!instruments.grid) return;
        var saved = instruments.grid.save(false); // false: don't include widget content, geometry only
        var byId = {};
        for (var i = 0; i < saved.length; i++) byId[saved[i].id] = saved[i];

        var defs = instruments.layouts[instruments.activeLayoutName] || [];
        for (var j = 0; j < defs.length; j++)
        {
            var g = byId[defs[j].id];
            if (!g) continue;
            defs[j].x = g.x; defs[j].y = g.y; defs[j].w = g.w; defs[j].h = g.h;
        }
        instruments.saveLayouts();
    },

    loadLayouts: function()
    {
        try
        {
            var raw = localStorage.getItem(instruments.storageKey);
            if (raw)
            {
                var parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') return parsed;
            }
        }
        catch (e)
        {
            console.error('[instruments] failed to parse saved layouts, starting fresh:', e);
        }
        // First run (nothing saved yet) or corrupted storage -- seed with the
        // hardcoded starter layout. This is a genuine starting point, not a
        // fixed template: it's just the initial content of the 'Vehicle' key
        // in instruments.layouts, freely editable/deletable/resizable like
        // any other layout from here on. The moment any change triggers
        // saveLayouts(), the edited version persists to localStorage and
        // this seed is never consulted again (loadLayouts() only runs once,
        // from init(), and only reaches this fallback when localStorage is
        // genuinely empty). Deep-copied via JSON round-trip so mutating the
        // returned layout (removeWidget()'s splice, captureLayoutFromGrid()'s
        // in-place x/y/w/h updates, etc.) can't corrupt defaultLayoutSeed
        // itself, which stays a pristine constant.
        return { 'Vehicle': JSON.parse(JSON.stringify(instruments.defaultLayoutSeed)) };
    },

    saveLayouts: function()
    {
        localStorage.setItem(instruments.storageKey, JSON.stringify(instruments.layouts));
    },

    setLayout: function(name)
    {
        if (!instruments.layouts[name]) return;
        instruments.activeLayoutName = name;
        instruments._loadActiveLayoutIntoGrid();
        instruments._updatePanelName();
        instruments._updateHashForLayout();
    },

    /** @brief keeps the URL a shareable deep link to whatever's actually on
     * screen, not just to the tab -- matches ui.openPage()'s own
     * hash-per-tab convention (#instruments), extended with a second
     * segment for the layout (#instruments/Name). Only meaningful while
     * already on the instruments tab; a no-op otherwise (setLayout() is
     * never called from another tab, and init() -- the other caller --
     * only ever runs once openPage() has already set ui.activeTabName to
     * 'instruments', so this reliably fires there too). */
    _updateHashForLayout: function()
    {
        if (ui.activeTabName === 'instruments' && instruments.activeLayoutName)
        {
            window.location.hash = 'instruments/' + encodeURIComponent(instruments.activeLayoutName);
        }
    },

    newLayout: function()
    {
        var name = prompt('New panel name:');
        if (!name) return;
        if (instruments.layouts[name]) { alert('A panel named "' + name + '" already exists.'); return; }
        instruments.layouts[name] = [];
        instruments.saveLayouts();
        instruments.setLayout(name);
    },

    deleteLayout: function()
    {
        var names = Object.keys(instruments.layouts);
        if (names.length <= 1) { alert("Can't delete the only remaining panel."); return; }
        if (!confirm('Delete panel "' + instruments.activeLayoutName + '"? This cannot be undone.')) return;
        delete instruments.layouts[instruments.activeLayoutName];
        instruments.saveLayouts();
        instruments.setLayout(Object.keys(instruments.layouts)[0]);
    },

    /** @brief restores the built-in 'Vehicle' panel to a fresh copy of
     * defaultLayoutSeed and switches to it -- the in-app equivalent of
     * clearing localStorage's esp8266-instruments-layouts key by hand, and
     * the only way to actually pick up seed changes once anything has ever
     * been saved: loadLayouts() only ever consults defaultLayoutSeed when
     * localStorage has nothing saved yet, so every edit/drag/resize since
     * permanently shadows it otherwise. Only touches the 'Vehicle' entry --
     * any other saved panel (e.g. a custom one the user built from
     * scratch) is left alone. */
    resetDefaultLayout: function()
    {
        if (!confirm('Restore the built-in "Vehicle" panel? Any customizations made to it will be lost. Other saved panels are not affected.')) return;
        instruments.layouts['Vehicle'] = JSON.parse(JSON.stringify(instruments.defaultLayoutSeed));
        instruments.saveLayouts();
        instruments._updatePanelName();
        instruments.setLayout('Vehicle');
    },

    /** @brief keeps the read-only name next to the "Instrument Panel"
     * header in sync -- switching itself happens via openPanelModal(). */
    _updatePanelName: function()
    {
        var nameEl = document.getElementById('instrumentsPanelName');
        if (nameEl) nameEl.textContent = instruments.activeLayoutName;
    },

    /** @brief the "Open instrument panel" button's dialog -- lists every
     * saved panel (click to switch, closing the dialog), plus New/Delete.
     * Rebuilt fresh on every open rather than kept in sync incrementally,
     * same approach _openWidgetModal() already uses. */
    openPanelModal: function()
    {
        modal.emptyModal('large');
        modal.setModalHeader('large', 'Instrument panels');

        var container = document.createElement('div');

        var list = document.createElement('div');
        list.className = 'instrument-panel-list';
        for (var name in instruments.layouts)
        {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'instrument-panel-list-item';
            btn.textContent = name;
            btn.classList.toggle('active', name === instruments.activeLayoutName);
            btn.addEventListener('click', instruments._makePanelModalHandler(name));
            list.appendChild(btn);
        }
        container.appendChild(list);

        var actionsRow = document.createElement('div');
        actionsRow.className = 'instrument-modal-actions';
        var newBtn = document.createElement('button');
        newBtn.type = 'button';
        newBtn.textContent = 'New panel';
        newBtn.addEventListener('click', function() { instruments.newLayout(); modal.hideModal('large'); });
        var deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.textContent = 'Delete panel';
        deleteBtn.addEventListener('click', function() { instruments.deleteLayout(); modal.hideModal('large'); });
        actionsRow.appendChild(newBtn);
        actionsRow.appendChild(deleteBtn);
        container.appendChild(actionsRow);

        document.getElementById('large-modal-content').appendChild(container);
        // Same scoped dark-theme override _openWidgetModal() uses -- see its
        // own comment (and instruments.css's) for why.
        document.getElementById('large-modal-overlay').classList.add('instrument-modal-theme');
        modal.showModal('large');
    },

    /** @brief closure factory for openPanelModal()'s per-button click
     * handler -- a plain inline closure inside that function's loop would
     * capture the loop's own `name` variable by reference, not by value
     * (var, not let), so every button would end up bound to whatever name
     * was left in scope after the loop finished rather than its own. */
    _makePanelModalHandler: function(name)
    {
        return function() { instruments.setLayout(name); modal.hideModal('large'); };
    },

    // ------------------------------------------------------------------
    // Edit mode
    // ------------------------------------------------------------------

    setEditMode: function(enabled)
    {
        instruments.editMode = enabled;
        if (instruments.grid) instruments.grid.setStatic(!enabled);

        var gridEl = document.getElementById('instruments-grid');
        if (gridEl) gridEl.classList.toggle('instruments-edit-mode', enabled);

        var btn = document.getElementById('instrumentsEditButton');
        if (btn)
        {
            btn.classList.toggle('active', enabled);
            btn.lastChild.textContent = enabled ? 'Done editing' : 'Edit panel';
        }
    },

    // ------------------------------------------------------------------
    // Add-widget flow (large modal, reusing the app's existing modal.js --
    // 'small' has no header element in this app's markup, only 'large' does;
    // this form is also more substantial than the 'small' variant's typical
    // short-confirmation use elsewhere in the codebase)
    // ------------------------------------------------------------------

    /** @brief opens the Add/Edit Instrument modal.
     * @param existingDef the widget being edited (pre-fills every field,
     *                     "Save" replaces it in place, same id/position),
     *                     or null/undefined to add a new one. */
    _openWidgetModal: function(existingDef)
    {
        if (!instruments.editMode) instruments.setEditMode(true);

        modal.emptyModal('large');
        modal.setModalHeader('large', existingDef ? 'Edit instrument' : 'Add instrument');

        var container = document.createElement('div');

        var paramLabel = document.createElement('label');
        paramLabel.textContent = 'Parameter';
        var paramSelect = document.createElement('select');
        paramSelect.id = 'instrumentsAddParam';
        var names = Object.keys(paramsCache.getData() || {}).sort();
        // Editing a widget bound to a name the connected device no longer
        // reports (stale/misconfigured binding) -- keep it selectable
        // instead of silently snapping to whatever option is first.
        if (existingDef && names.indexOf(existingDef.params.name) === -1) names.unshift(existingDef.params.name);
        for (var i = 0; i < names.length; i++)
        {
            var opt = document.createElement('option');
            opt.value = names[i];
            opt.textContent = names[i];
            paramSelect.appendChild(opt);
        }
        if (existingDef) paramSelect.value = existingDef.params.name;
        container.appendChild(paramLabel);
        container.appendChild(paramSelect);
        container.appendChild(document.createElement('br'));

        // Universal, not a renderer configField -- every widget type can
        // have a title override (e.g. "din_start" -> "Start"), so this
        // isn't something each renderer should have to declare separately.
        var titleLabel = document.createElement('label');
        titleLabel.textContent = 'Title (optional -- overrides the parameter name)';
        var titleInput = document.createElement('input');
        titleInput.type = 'text';
        titleInput.id = 'instrumentsAddTitle';
        titleInput.placeholder = paramSelect.value || '';
        if (existingDef && existingDef.title) titleInput.value = existingDef.title;
        container.appendChild(titleLabel);
        container.appendChild(titleInput);
        container.appendChild(document.createElement('br'));

        var typeLabel = document.createElement('label');
        typeLabel.textContent = 'Display as';
        var typeSelect = document.createElement('select');
        typeSelect.id = 'instrumentsAddType';
        for (var type in instruments.renderers)
        {
            var topt = document.createElement('option');
            topt.value = type;
            topt.textContent = instruments.renderers[type].label || type;
            typeSelect.appendChild(topt);
        }
        if (existingDef) typeSelect.value = existingDef.type;
        container.appendChild(typeLabel);
        container.appendChild(typeSelect);
        container.appendChild(document.createElement('br'));

        // Initial grid size -- the other two layout-definition fields
        // (besides x/y, which GridStack auto-places via its own gravity, and
        // id, which is generated) not otherwise exposed here. Pre-filled
        // from the selected type's own default size and re-synced whenever
        // that type changes, same as title's placeholder -- freely
        // resizable by dragging afterward regardless, so this is a
        // convenience for picking a reasonable starting size, not the only
        // chance to get it right.
        var sizeLabel = document.createElement('label');
        sizeLabel.textContent = 'Initial size (columns x rows)';
        var sizeRow = document.createElement('div');
        sizeRow.className = 'instrument-modal-size-row';
        var widthInput = document.createElement('input');
        widthInput.type = 'number';
        widthInput.id = 'instrumentsAddWidth';
        widthInput.min = '1';
        widthInput.max = '12';
        var heightInput = document.createElement('input');
        heightInput.type = 'number';
        heightInput.id = 'instrumentsAddHeight';
        heightInput.min = '1';
        heightInput.max = '12';
        sizeRow.appendChild(widthInput);
        sizeRow.appendChild(heightInput);
        container.appendChild(sizeLabel);
        container.appendChild(sizeRow);
        container.appendChild(document.createElement('br'));

        // Generic configFields section -- rebuilt whenever the selected
        // renderer type changes, driven entirely by that renderer's own
        // configFields declaration (instruments-renderers.js) rather than a
        // hardcoded per-type form, so a future renderer just needs to
        // declare configFields to get a working "Add instrument" form for free.
        var fieldsContainer = document.createElement('div');
        fieldsContainer.id = 'instrumentsAddFields';
        container.appendChild(fieldsContainer);

        var fieldInputs = {};
        var rebuildFields = function() {
            fieldsContainer.innerHTML = '';
            fieldInputs = {};
            var renderer = instruments.renderers[typeSelect.value];
            var fields = (renderer && renderer.configFields) || [];
            for (var i = 0; i < fields.length; i++)
            {
                var field = fields[i];
                var flabel = document.createElement('label');
                flabel.textContent = field.label;
                var input;
                if (field.type === 'select')
                {
                    input = document.createElement('select');
                    for (var j = 0; j < field.options.length; j++)
                    {
                        var fopt = document.createElement('option');
                        fopt.value = field.options[j].value;
                        fopt.textContent = field.options[j].label;
                        input.appendChild(fopt);
                    }
                }
                else
                {
                    input = document.createElement('input');
                    input.type = field.type === 'number' ? 'number' : 'text';
                }
                // Only pre-filled when the widget being edited is still the
                // same renderer type -- switching type mid-edit (like the
                // add flow) has no existing values for a different
                // renderer's fields.
                if (existingDef && existingDef.type === typeSelect.value && existingDef.params && existingDef.params[field.key] !== undefined)
                {
                    input.value = existingDef.params[field.key];
                }
                fieldInputs[field.key] = input;
                fieldsContainer.appendChild(flabel);
                fieldsContainer.appendChild(input);
                fieldsContainer.appendChild(document.createElement('br'));
            }
        };

        var syncSizeToType = function() {
            var size = instruments.defaultSize[typeSelect.value] || { w: 3, h: 2 };
            widthInput.value = size.w;
            heightInput.value = size.h;
        };

        var syncTypeToParam = function() {
            if (!paramSelect.value) return;
            var described = instruments.describeParam(paramSelect.value);
            typeSelect.value = instruments.suggestRendererFor(described);
            titleInput.placeholder = paramSelect.value;
            rebuildFields();
            syncSizeToType();
        };
        paramSelect.addEventListener('change', syncTypeToParam);
        typeSelect.addEventListener('change', function() { rebuildFields(); syncSizeToType(); });

        if (existingDef)
        {
            // Don't re-suggest type/size from the param the way a fresh Add
            // does -- this widget's type/size were already a deliberate
            // choice. Just build the config fields against the now-correct
            // paramSelect/typeSelect values and apply this widget's own
            // saved size.
            rebuildFields();
            widthInput.value = existingDef.w;
            heightInput.value = existingDef.h;
        }
        else if (names.length) syncTypeToParam();
        else { rebuildFields(); syncSizeToType(); }

        var submitBtn = document.createElement('button');
        submitBtn.type = 'button';
        submitBtn.textContent = existingDef ? 'Save' : 'Add';
        submitBtn.addEventListener('click', function() {
            if (!paramSelect.value) return;

            // try/finally -- a thrown error partway through would otherwise
            // abort before modal.hideModal() ran, leaving the modal overlay
            // (position:fixed, full-viewport) invisibly stuck capturing
            // every click. Always closes either way; a real failure is
            // still logged, not silently swallowed.
            try
            {
                var type = typeSelect.value;
                var defaultSize = instruments.defaultSize[type] || { w: 3, h: 2 };
                // User-editable width/height fall back to the type's own
                // default for anything blank or not a sane positive integer
                // (e.g. cleared by hand) rather than passing through a
                // garbage size GridStack would have to cope with.
                var w = Math.max(1, parseInt(widthInput.value, 10) || defaultSize.w);
                var h = Math.max(1, parseInt(heightInput.value, 10) || defaultSize.h);
                var params = { name: paramSelect.value };
                for (var key in fieldInputs)
                {
                    var val = fieldInputs[key].value;
                    if (val === '') continue;
                    params[key] = fieldInputs[key].tagName === 'INPUT' && fieldInputs[key].type === 'number' ? Number(val) : val;
                }

                var def, defs;
                if (existingDef)
                {
                    // Same id (and x/y, if GridStack had placed it) so this
                    // reappears in the same cell instead of landing at the
                    // end of the grid.
                    def = { id: existingDef.id, type: type, w: w, h: h, params: params };
                    if (existingDef.x !== undefined) def.x = existingDef.x;
                    if (existingDef.y !== undefined) def.y = existingDef.y;
                    if (titleInput.value.trim()) def.title = titleInput.value.trim();

                    instruments._teardownWidget(existingDef.id);
                    instruments.createWidget(def);
                    defs = instruments.layouts[instruments.activeLayoutName];
                    var idx = -1;
                    for (var di = 0; di < defs.length; di++) if (defs[di].id === existingDef.id) { idx = di; break; }
                    if (idx !== -1) defs[idx] = def; else defs.push(def);
                }
                else
                {
                    var id = 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
                    def = { id: id, type: type, w: w, h: h, params: params };
                    if (titleInput.value.trim()) def.title = titleInput.value.trim();

                    instruments.createWidget(def);
                    defs = instruments.layouts[instruments.activeLayoutName];
                    defs.push(def);
                }
                instruments.captureLayoutFromGrid();
            }
            catch (e)
            {
                console.error('[instruments] failed to save instrument:', e);
                alert('Could not save that instrument -- see the browser console for details.');
            }
            finally
            {
                modal.hideModal('large');
            }
        });

        var cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.textContent = 'Cancel';
        cancelBtn.addEventListener('click', function() { modal.hideModal('large'); });

        // Same row, not stacked -- style.css's base `button` rule is
        // display:flex (block-level), which otherwise makes each button
        // claim a full line on its own as plain siblings.
        var actionsRow = document.createElement('div');
        actionsRow.className = 'instrument-modal-actions';
        actionsRow.appendChild(submitBtn);
        actionsRow.appendChild(cancelBtn);
        container.appendChild(actionsRow);

        document.getElementById('large-modal-content').appendChild(container);
        // Scoped dark-theme override -- see instruments.css's own comment on
        // .instrument-modal-theme for why this is added/removed here rather
        // than restyling the shared #large-modal-* IDs unconditionally.
        // modal.hideModal() strips it again on every close path (Add,
        // Cancel, or the built-in "X" button), so it can never leak into a
        // later, unrelated large-modal use elsewhere in the app.
        document.getElementById('large-modal-overlay').classList.add('instrument-modal-theme');
        modal.showModal('large');
    },

    addWidget: function()
    {
        instruments._openWidgetModal(null);
    },

    editWidget: function(id)
    {
        var w = instruments.widgets[id];
        if (w) instruments._openWidgetModal(w.def);
    }
};
