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

// The five v1 renderer types. Each is registered into instruments.renderers
// with the uniform shape {label, create(el, def) -> handle,
// update(handle, described, def), destroy(handle), configFields}. Renderers
// only ever read the `described` object instruments.describeParam() hands
// them -- never paramsCache or instrumentHints directly -- so a param
// paramsCache doesn't currently have (described.exists === false) is just a
// placeholder here, never a thrown error.
//
// This file must load after instruments.js (which owns the `renderers`
// object these register into) and after gauge.min.js (canvas-gauges, for
// the Gauge renderer's RadialGauge) -- see index.html's script order and
// ui.js's initLazyTabContent(), which lazy-loads gauge.min.js before
// instruments.init() ever creates a widget.

// ---------------------------------------------------------------------
// Value -- plain numeric/text/duration readout
// ---------------------------------------------------------------------
instruments.renderers.value = {
    label: 'Value',

    // Only meaningful for a semantic with zones (temperature/auxvoltage/
    // etc.) -- shown regardless since configFields has no per-semantic
    // conditional display, same as e.g. status's "Bit" field showing even
    // for non-bitmask params. Blank means "use the firmware companion or
    // semantic default, if any" -- see instruments._withEffectiveSafeZone().
    configFields: [
        { key: 'safeMin', label: 'Safe range min (blank = automatic)', type: 'number' },
        { key: 'safeMax', label: 'Safe range max (blank = automatic)', type: 'number' }
    ],

    create: function(el, def)
    {
        var described = instruments.describeParam(def.params.name);
        var titleEl = instruments._buildTitle(def, described);
        el.appendChild(titleEl);

        var row = document.createElement('div');
        row.className = 'instrument-value-row';
        var valueEl = document.createElement('span');
        valueEl.className = 'instrument-value';
        var unitEl = document.createElement('span');
        unitEl.className = 'instrument-unit';
        row.appendChild(valueEl);
        row.appendChild(unitEl);
        el.appendChild(row);

        return { valueEl: valueEl, unitEl: unitEl, titleEl: titleEl };
    },

    update: function(handle, described, def)
    {
        instruments._refreshInfoIcon(handle.titleEl._infoIcon, described);

        if (!described.exists)
        {
            handle.valueEl.textContent = '--';
            handle.unitEl.textContent = 'n/a';
            handle.valueEl.classList.remove('fault-active', 'zone-warning', 'zone-danger');
            return;
        }
        // uptime's raw value is centiseconds (ms/10) -- see ui.formatUptime()'s
        // own comment -- reuse that existing, already-correct conversion
        // rather than guessing at firmware tick semantics again here.
        if (described.semantic === 'duration' && typeof described.raw === 'number')
        {
            handle.valueEl.textContent = ui.formatUptime(described.raw * 10);
            handle.unitEl.textContent = '';
            return;
        }
        handle.valueEl.textContent = (typeof described.value === 'number')
            ? instruments.formatNumber(described.value)
            : (described.value === undefined || described.value === null ? '--' : String(described.value));
        handle.unitEl.textContent = described.unit || '';

        // "Quiet unless interesting" -- a fault-semantic Value (e.g. Last
        // Error) stays in the same dim cyan every other Value widget uses
        // while nothing's wrong, and only calls itself out (red, glowing)
        // once instruments._isFaultActive() says there's an actual active
        // fault to see. Every other semantic with defined zones (e.g. a 12V
        // aux reading, or a temperature shown via the Value renderer rather
        // than a full gauge) gets the same treatment via
        // instruments._zoneSeverity() -- quiet/default at 'safe', amber at
        // 'warning', red+glowing at 'danger'. A semantic with no zones (or
        // no semantic at all) just never gets either class -- same plain
        // look as always.
        if (described.semantic === 'fault')
        {
            handle.valueEl.classList.toggle('fault-active', instruments._isFaultActive(described));
        }
        else
        {
            var severity = instruments._zoneSeverity(instruments._withEffectiveSafeZone(described, def));
            handle.valueEl.classList.toggle('zone-warning', severity === 'warning');
            handle.valueEl.classList.toggle('zone-danger', severity === 'danger');
        }
    },

    destroy: function() {}
};

// ---------------------------------------------------------------------
// Shared canvas-gauges wrapper for Gauge (RadialGauge) and Vertical Gauge
// (LinearGauge) -- both need the same lifecycle (measure/rebuild-on-resize
// via ResizeObserver, pause/resume, destroy) and share almost all of their
// color config; only the gauge class, size formula, and a few shape-specific
// options (needle vs. bar) actually differ. Extracted so those two things
// can't silently drift out of sync the way they already did once (a
// valueInt padding bug fixed on one, not initially checked on the other).
//
// opts.GaugeClass is a STRING ('RadialGauge'/'LinearGauge'), not the class
// itself -- this factory runs at script-parse time on every page load, but
// gauge.min.js (which defines those globals) is lazy-loaded only once the
// Instruments tab is first opened, so the class doesn't exist yet when
// renderers are registered. Resolved via window[...] inside buildOrResize()
// instead, deferring the lookup until it's actually safe.
//
// @param opts.label            renderer label (Add Instrument dropdown)
// @param opts.canvasIdPrefix   e.g. 'gauge-canvas-'
// @param opts.GaugeClass       'RadialGauge' or 'LinearGauge'
// @param opts.showUnits        whether to pass described.unit through to
//                               canvas-gauges' own units line
// @param opts.computeSize(rect) -> {width, height} for the canvas
// @param opts.applyShapeConfig(config, style) mutates the shared config
//                               with shape-specific keys (colorNeedle vs.
//                               colorBar, etc)
// @param opts.extraUpdate(handle, described) optional, called at the end of
//                               update() for renderer-specific extras (e.g.
//                               Vertical Gauge's zone-severity text color)
instruments._buildCanvasGaugeRenderer = function(opts)
{
    return {
        label: opts.label,

        // Same override as the Value/Centered-Bar renderers -- see instruments._withEffectiveSafeZone().
        configFields: [
            { key: 'safeMin', label: 'Safe range min (blank = automatic)', type: 'number' },
            { key: 'safeMax', label: 'Safe range max (blank = automatic)', type: 'number' }
        ],

        create: function(el, def)
        {
            var name = def.params.name;
            var described = instruments.describeParam(name);

            var titleEl = instruments._buildTitle(def, described);
            el.appendChild(titleEl);

            // A plain flex:1 wrapper claims the remaining space (measured
            // below) -- the <canvas> itself gets an explicit pixel
            // width/height instead of being CSS-sized directly, since a
            // canvas's CSS box size and its drawing-buffer size are
            // independent: letting flexbox stretch the canvas element
            // resizes the box without redrawing the buffer, distorting the
            // already-drawn content instead of resizing it cleanly.
            var wrap = document.createElement('div');
            wrap.className = 'instrument-gauge-wrap';
            el.appendChild(wrap);

            var canvas = document.createElement('canvas');
            canvas.id = opts.canvasIdPrefix + def.id;
            wrap.appendChild(canvas);

            var handle = { gauge: null, min: described.min, max: described.max, latest: described, lastSize: 0, titleEl: titleEl, def: def };

            // A single requestAnimationFrame-deferred measurement only
            // catches the very first paint -- GridStack settles column
            // widths in at least one further layout pass after that, and a
            // canvas's drawing buffer doesn't follow later CSS size changes
            // on its own (see the file-level comment on
            // .instrument-gauge-wrap in instruments.css). A ResizeObserver
            // on wrap catches every actual size change instead: first
            // paint, GridStack's later settling, window resize, and a user
            // drag-resizing the cell.
            var buildOrResize = function() {
                var rect = wrap.getBoundingClientRect();
                var size = opts.computeSize(rect);
                if (Math.abs(size.height - handle.lastSize) < 3) return; // no real change -- avoid rebuild churn
                handle.lastSize = size.height;

                canvas.style.width = size.width + 'px';
                canvas.style.height = size.height + 'px';

                var d = handle.latest;
                var s = instruments.styleFor(instruments._withEffectiveSafeZone(d, def));
                // Speed is genuinely integer on real hardware: Encoder::
                // GetSpeed() (inc_encoder.cpp) truncates via FP_TOINT (a
                // bit-shift, not rounding) before Param::SetInt stores it,
                // so a real device can never report a fractional rpm.
                // canvas-gauges' digital-readout box defaults to 2 decimal
                // places regardless of the source data's real precision,
                // which would otherwise fabricate precision no reading has.
                // Gated on the semantic, not the renderer type, since a
                // future gauge for something genuinely fractional (e.g.
                // fstat) shouldn't inherit this.
                var isIntegerSemantic = d.semantic === 'speed';
                if (handle.gauge && typeof handle.gauge.destroy === 'function') handle.gauge.destroy();

                var config = {
                    renderTo: canvas.id,
                    width: size.width,
                    height: size.height,
                    minValue: d.min,
                    maxValue: d.max,
                    value: (typeof d.raw === 'number') ? d.raw : d.min,
                    units: opts.showUnits ? (d.unit || '') : '',
                    majorTicks: instruments._niceTicks(d.min, d.max, null, isIntegerSemantic),
                    minorTicks: 2,
                    // valueInt is a zero-pad floor ("7" -> "007" at the
                    // library's default of 3), not a width cap: a value
                    // with more digits than valueInt is never truncated,
                    // the box just draws wider (sized from the actual
                    // digit count of the value and every tick label). So
                    // there's no reason to ask for more than the minimum.
                    valueInt: 1,
                    valueDec: isIntegerSemantic ? 0 : 2,
                    highlights: s.highlights || [],
                    colorPlate: instruments.getThemeColor('bg-start', '#0b121a'),
                    colorMajorTicks: instruments.getThemeColor('accent-secondary', '#5fb8ab'),
                    colorMinorTicks: instruments.getThemeColor('border-subtle', '#2a3d43'),
                    colorNumbers: instruments.getThemeColor('text', '#c9fff0'),
                    colorUnits: instruments.getThemeColor('muted', '#4a6470'),
                    colorBorderOuter: instruments.getThemeColor('border', '#1b2530'),
                    colorBorderMiddle: instruments.getThemeColor('bg-end', '#0e1620'),
                    colorBorderInner: instruments.getThemeColor('bg-end', '#0e1620'),
                    valueBox: true,
                    // canvas-gauges' default valueBox is a light grey box
                    // with small dark text -- a low-contrast mismatch
                    // against this dark theme. Styled to match instead.
                    colorValueBoxRect: instruments.getThemeColor('border', '#1b2530'),
                    colorValueBoxRectEnd: instruments.getThemeColor('bg-end', '#0e1620'),
                    colorValueBoxBackground: instruments.getThemeColor('bg-deepest', '#05080c'),
                    colorValueBoxShadow: 'rgba(0,0,0,0)',
                    colorValueText: instruments.getThemeColor('text', '#c9fff0'),
                    animationRule: 'linear',
                    animationDuration: 200
                };
                opts.applyShapeConfig(config, s);

                var GaugeClass = window[opts.GaugeClass];
                handle.gauge = new GaugeClass(config).draw();
                handle.min = d.min;
                handle.max = d.max;
            };

            handle.wrap = wrap;
            if (typeof ResizeObserver !== 'undefined')
            {
                handle._ro = new ResizeObserver(buildOrResize);
                handle._ro.observe(wrap);
            }
            else
            {
                requestAnimationFrame(buildOrResize);
            }

            return handle;
        },

        update: function(handle, described)
        {
            handle.latest = described;
            instruments._refreshInfoIcon(handle.titleEl._infoIcon, described);
            if (!handle.gauge) return; // construction hasn't run yet -- it'll pick up handle.latest when it does

            if (described.min !== handle.min || described.max !== handle.max)
            {
                var s = instruments.styleFor(instruments._withEffectiveSafeZone(described, handle.def));
                // Same integer-semantic gate as create() above -- min/max
                // can change live (e.g. speed's fmax/respolepairs-derived
                // ceiling isn't known until the fast loop's companion fetch
                // lands), so tick labels need to keep matching on every
                // rebuild, not just the first.
                var isIntegerSemantic = described.semantic === 'speed';
                handle.gauge.update({ minValue: described.min, maxValue: described.max, majorTicks: instruments._niceTicks(described.min, described.max, null, isIntegerSemantic), highlights: s.highlights || [] });
                handle.min = described.min;
                handle.max = described.max;
            }
            if (typeof described.raw === 'number') handle.gauge.value = described.raw;
            if (opts.extraUpdate) opts.extraUpdate(handle, described);
        },

        /** @brief pause()/resume() are optional hooks instruments.pause()/
         * resume() calls for every widget's renderer. Without these, leaving
         * this tab left the ResizeObserver watching wrap active -- a
         * display:none ancestor (the hidden tabdiv) collapses wrap to ~0x0,
         * which the observer reports as a real size change, triggering a
         * full gauge rebuild for a size nobody's looking at, then ANOTHER
         * rebuild back to the real size on return. Disconnecting while
         * paused and re-observing on resume avoids both wasted rebuilds --
         * if the real size hasn't changed while away, buildOrResize()'s own
         * epsilon check skips rebuilding entirely once resumed. */
        pause: function(handle)
        {
            if (handle._ro) handle._ro.disconnect();
        },

        resume: function(handle)
        {
            if (handle._ro && handle.wrap) handle._ro.observe(handle.wrap);
        },

        destroy: function(handle)
        {
            if (handle._ro) handle._ro.disconnect();
            if (handle.gauge && typeof handle.gauge.destroy === 'function') handle.gauge.destroy();
        }
    };
};

// Gauge -- canvas-gauges RadialGauge.
instruments.renderers.gauge = instruments._buildCanvasGaugeRenderer({
    label: 'Gauge',
    canvasIdPrefix: 'gauge-canvas-',
    GaugeClass: 'RadialGauge',
    showUnits: true,
    computeSize: function(rect) {
        var size = Math.max(60, Math.min(rect.width || 160, rect.height || 160) - 4);
        return { width: size, height: size };
    },
    applyShapeConfig: function(config, s) {
        config.colorNeedle = s.accent;
        config.colorNeedleEnd = s.accent;
        config.fontValueSize = 20;
    }
});

// Vertical Gauge -- canvas-gauges LinearGauge, oriented vertically by giving
// it a taller-than-wide box (the library picks orientation from the
// width/height it's constructed with, not a separate config flag). Unlike
// Centered-Bar, this has no zero-centering logic -- it's a plain min-to-max
// fill, right for a unidirectional quantity like a DC bus/pack voltage (no
// regen-style negative range to represent), reading as the classic
// "thermometer" instrument-cluster style.
instruments.renderers.lineargauge = instruments._buildCanvasGaugeRenderer({
    label: 'Vertical Gauge',
    canvasIdPrefix: 'lineargauge-canvas-',
    GaugeClass: 'LinearGauge',
    // No separate units label -- canvas-gauges only ever renders it as its
    // own line (no option to fuse it into the value box text in the
    // vendored build), and on this renderer's narrow, tall layout that line
    // costs real vertical space for one letter ("V"). Unit is still fully
    // available via the info-icon tooltip.
    showUnits: false,
    computeSize: function(rect) {
        var height = Math.max(60, rect.height || 140);
        // height*0.4 is load-bearing, not just a size preference: canvas-
        // gauges picks the gauge's orientation from whichever dimension the
        // canvas is constructed with is larger, not a separate config flag
        // (see this renderer's own file-level comment). Dropping this cap
        // entirely (tried once) let width reach/exceed height on a wide
        // widget and flipped the whole gauge to horizontal -- confirmed live
        // as the garbled, doubled-tick-label wreckage that produced. Text
        // size instead comes from keeping the *bar* narrow via barWidth
        // below, independent of canvas size, plus an explicit
        // fontNumbersSize -- not from growing the canvas past this cap.
        var width = Math.max(28, Math.min((rect.width || 60) * 0.8, height * 0.4));
        return { width: width, height: height };
    },
    applyShapeConfig: function(config, s) {
        config.colorBarProgress = s.accent;
        config.colorBar = instruments.getThemeColor('bg-end', '#0e1620');
        config.colorBarStroke = instruments.getThemeColor('border', '#1b2530');
        // canvas-gauges' default bezel doesn't match this dark theme, and
        // its default border is thicker than wanted -- thinned via
        // borderShadowWidth so it reads as a quiet frame.
        config.borderShadowWidth = 1;
        // canvas-gauges draws a circular "bulb" at the bar's start by
        // default (the classic thermometer look) -- 0 gives a plain
        // rectangular bar instead, matching every other straight-edged
        // widget in this panel.
        config.barBeginCircle = 0;
        // Narrow bar (% of the now-full-width canvas, default is 20) so the
        // label text on both sides has real room, plus an explicit bump to
        // fontNumbersSize rather than leaving it to auto-scale alone.
        config.barWidth = 14;
        config.fontNumbersSize = 26;
    },
    // "Quiet unless interesting" for the value readout itself, same as the
    // Value renderer's zone-severity handling -- e.g. Battery Voltage's
    // number stays the normal accent color while within udcmin/udcmax, and
    // turns red once genuinely outside the real safe-operating window (see
    // instruments._zonesFor()). Only updates the gauge when severity
    // actually changes, not every tick.
    extraUpdate: function(handle, described) {
        var severity = instruments._zoneSeverity(instruments._withEffectiveSafeZone(described, handle.def));
        if (severity !== handle.severity)
        {
            handle.severity = severity;
            var textColor = severity === 'danger' ? instruments.getThemeColor('danger', '#ff3b3b')
                : (severity === 'warning' ? instruments.getThemeColor('warning', '#ffb400') : instruments.getThemeColor('text', '#c9fff0'));
            handle.gauge.update({ colorValueText: textColor });
        }
    }
});

// ---------------------------------------------------------------------
// Centered-Bar -- hand-built zero-centered bar, not canvas-gauges'
// LinearGauge, which has no first-class "center" concept: an asymmetric
// range like -20%/+100% regen/drive would need an artificial symmetric
// range to fake a centered zero with it. Also covers battery-SOC as the
// degenerate min=0 case (zero mark sits at the left edge, behaving like a
// normal left-anchored bar).
// ---------------------------------------------------------------------
instruments.renderers.centeredbar = {
    label: 'Centered Bar',

    // Same override as the Value renderer -- see instruments._withEffectiveSafeZone().
    configFields: [
        { key: 'safeMin', label: 'Safe range min (blank = automatic)', type: 'number' },
        { key: 'safeMax', label: 'Safe range max (blank = automatic)', type: 'number' }
    ],

    create: function(el, def)
    {
        var described = instruments.describeParam(def.params.name);
        var titleEl = instruments._buildTitle(def, described);
        el.appendChild(titleEl);

        var track = document.createElement('div');
        track.className = 'instrument-centerbar-track';
        var zero = document.createElement('div');
        zero.className = 'instrument-centerbar-zero';
        var fill = document.createElement('div');
        fill.className = 'instrument-centerbar-fill';
        track.appendChild(zero);
        track.appendChild(fill);
        el.appendChild(track);

        var labels = document.createElement('div');
        labels.className = 'instrument-centerbar-labels';
        var minLabel = document.createElement('span');
        var valueLabel = document.createElement('span');
        valueLabel.className = 'instrument-centerbar-value';
        var maxLabel = document.createElement('span');
        labels.appendChild(minLabel);
        labels.appendChild(valueLabel);
        labels.appendChild(maxLabel);
        el.appendChild(labels);

        return { fill: fill, zero: zero, minLabel: minLabel, valueLabel: valueLabel, maxLabel: maxLabel, titleEl: titleEl };
    },

    update: function(handle, described, def)
    {
        instruments._refreshInfoIcon(handle.titleEl._infoIcon, described);

        var min = described.min, max = described.max;
        var range = max - min;
        var raw = (typeof described.raw === 'number') ? described.raw : min;

        var clamp = function(v) { return Math.max(0, Math.min(100, v)); };
        var zeroPct = range > 0 ? clamp(((0 - min) / range) * 100) : 0;
        var valuePct = range > 0 ? clamp(((raw - min) / range) * 100) : 0;

        handle.zero.style.left = zeroPct + '%';
        handle.fill.style.left = Math.min(zeroPct, valuePct) + '%';
        handle.fill.style.width = Math.abs(valuePct - zeroPct) + '%';
        handle.fill.classList.toggle('negative', raw < 0);
        handle.fill.classList.toggle('positive', raw > 0);

        handle.minLabel.textContent = instruments.formatNumber(min);
        handle.maxLabel.textContent = instruments.formatNumber(max);
        handle.valueLabel.textContent = described.exists
            ? instruments.formatNumber(raw) + (described.unit ? ' ' + described.unit : '')
            : '--';

        // Same "quiet unless interesting" treatment as the Value renderer --
        // e.g. SOC stays plain cyan until it's actually low, same real-or-
        // configured threshold either way (instruments._withEffectiveSafeZone()).
        var severity = described.exists ? instruments._zoneSeverity(instruments._withEffectiveSafeZone(described, def)) : null;
        handle.valueLabel.classList.toggle('zone-warning', severity === 'warning');
        handle.valueLabel.classList.toggle('zone-danger', severity === 'danger');
    },

    destroy: function() {}
};

// ---------------------------------------------------------------------
// State -- mutually-exclusive enum display. Default variant is plain
// resolved text; 'shifter' variant (def.params.variant) renders every known
// option as a pill row with the active one highlighted (covers FWD/N/REV).
// ---------------------------------------------------------------------
instruments.renderers.state = {
    label: 'State',
    configFields: [
        { key: 'variant', label: 'Style', type: 'select', options: [
            { value: 'default', label: 'Text' },
            { value: 'shifter', label: 'Shifter pills' }
        ] }
    ],

    create: function(el, def)
    {
        var described = instruments.describeParam(def.params.name);
        var variant = (def.params && def.params.variant) || 'default';

        // 'shifter' skips the separate title caption -- a row of R/N/D-style
        // pills is self-explanatory the way a car's actual gear selector is,
        // unlike a bare number or gauge that needs a label to say what it's
        // showing. 'default' (plain resolved text) keeps the caption since
        // the text alone doesn't say what it represents.
        var titleEl = null;
        if (variant !== 'shifter')
        {
            titleEl = instruments._buildTitle(def, described);
            el.appendChild(titleEl);
        }

        var body = document.createElement('div');
        body.className = 'instrument-state-body';
        el.appendChild(body);

        var handle = { body: body, variant: variant, pillsKey: null, pills: {}, textEl: null, titleEl: titleEl };
        instruments._renderStateBody(handle, described);
        return handle;
    },

    update: function(handle, described)
    {
        if (handle.titleEl) instruments._refreshInfoIcon(handle.titleEl._infoIcon, described);
        instruments._renderStateBody(handle, described);
    },

    destroy: function() {}
};

/** @brief shared by the state renderer's create()/update() so both variants
 * go through one code path -- pills are only rebuilt when the enum's key set
 * actually changes (normally never, for an already-connected device), not
 * every tick. */
instruments._renderStateBody = function(handle, described)
{
    if (handle.variant === 'shifter' && described.enums)
    {
        var keys = Object.keys(described.enums).sort(function(a, b) { return Number(a) - Number(b); });
        var keySig = keys.join(',');
        if (handle.pillsKey !== keySig)
        {
            handle.body.innerHTML = '';
            handle.pills = {};
            for (var i = 0; i < keys.length; i++)
            {
                var pill = document.createElement('span');
                pill.className = 'instrument-state-pill';
                pill.textContent = described.enums[keys[i]];
                handle.body.appendChild(pill);
                handle.pills[keys[i]] = pill;
            }
            handle.pillsKey = keySig;
        }
        for (var k in handle.pills)
        {
            handle.pills[k].classList.toggle('active', described.exists && String(described.raw) === k);
        }
    }
    else
    {
        if (!handle.textEl)
        {
            handle.body.innerHTML = '';
            handle.textEl = document.createElement('div');
            handle.textEl.className = 'instrument-state-text';
            handle.body.appendChild(handle.textEl);
        }
        handle.textEl.textContent = described.exists ? String(described.value) : '--';
    }
};

// ---------------------------------------------------------------------
// Boolean/Status -- default (badge) or 'telltale' (LED) variant. Bitmask
// params bind to a single bit via def.params.bit, using the same
// ui.isBitmaskEnum() classification the Params tab already relies on.
// LED color follows described.semantic ('fault' -> red when lit, 'status'
// or unknown -> neutral blue when lit) -- see instruments-hints.js for why
// that distinction exists (a lit CRUISE indicator is good news, a lit
// OVERCURRENT indicator isn't, and nothing in the wire format itself
// distinguishes them).
// ---------------------------------------------------------------------
instruments.renderers.status = {
    label: 'Boolean / Status',
    configFields: [
        { key: 'variant', label: 'Style', type: 'select', options: [
            { value: 'default', label: 'Badge' },
            { value: 'telltale', label: 'Telltale LED' }
        ] },
        { key: 'bit', label: 'Bit (bitmask params only)', type: 'number' },
        // Overrides the semantic-based default (fault -> red, else -> blue).
        // The demo panel used a distinct color per telltale (START green,
        // CRUISE blue, BRAKE red) that a binary status/fault split can't
        // express on its own -- this lets any widget opt into a specific
        // color instead, without inventing more semantic categories for
        // what's really a per-widget/per-installation styling choice.
        { key: 'color', label: 'Color (blank = automatic)', type: 'select', options: [
            { value: '', label: 'Automatic' },
            { value: 'green', label: 'Green' },
            { value: 'blue', label: 'Blue' },
            { value: 'amber', label: 'Amber' },
            { value: 'red', label: 'Red' }
        ] }
    ],

    create: function(el, def)
    {
        var described = instruments.describeParam(def.params.name);
        var variant = (def.params && def.params.variant) || 'default';
        var bitRaw = def.params && def.params.bit;
        var bit = (bitRaw === undefined || bitRaw === null || bitRaw === '') ? null : Number(bitRaw);
        var color = (def.params && def.params.color) || null;

        if (variant === 'telltale')
        {
            // One glowing badge showing the widget's title/display name,
            // matching the actual demo panel this was modeled on -- not a
            // separate caption + small LED dot + "ON"/"OFF" text. This is
            // the "self-explanatory, no title needed" case: a real dashboard
            // telltale lamp doesn't say "BRAKE: ON", the whole lamp is the
            // word and its glow *is* the state. position:relative so the
            // corner-pinned info icon below has something to anchor to
            // without needing .instrument-widget-body's own position.
            var badge = document.createElement('div');
            badge.className = 'instrument-telltale-badge';
            badge.textContent = instruments._displayTitle(def);
            el.appendChild(badge);

            // Corner-pinned rather than inline (as the 'default' variant's
            // title gets via _buildTitle()) -- a telltale badge has no
            // separate title row for an icon to sit next to, and the badge
            // text itself fills the whole widget, so the icon is instead
            // absolutely positioned over the badge's own top-right corner
            // (see .instrument-info-icon-corner in instruments.css).
            var info = instruments._createInfoIcon(described);
            info.classList.add('instrument-info-icon-corner');
            el.appendChild(info);

            return { variant: variant, badge: badge, bit: bit, color: color, infoIcon: info };
        }

        // 'default' (compact badge/list) variant -- title caption + small
        // LED + resolved ON/OFF or enum text. Kept as-is: this is the more
        // data-dense reading context, where the value itself isn't
        // self-explanatory the way a named telltale lamp is.
        var titleEl = instruments._buildTitle(def, described);
        el.appendChild(titleEl);
        var body = document.createElement('div');
        body.className = 'instrument-status-body instrument-status-default';
        var led = document.createElement('span');
        led.className = 'instrument-status-led';
        var label = document.createElement('span');
        label.className = 'instrument-status-label';
        body.appendChild(led);
        body.appendChild(label);
        el.appendChild(body);
        return { variant: variant, led: led, label: label, bit: bit, color: color, titleEl: titleEl };
    },

    update: function(handle, described)
    {
        if (handle.titleEl) instruments._refreshInfoIcon(handle.titleEl._infoIcon, described);
        if (handle.infoIcon) instruments._refreshInfoIcon(handle.infoIcon, described);

        var on = false;
        var text = '--';

        if (described.exists && described.raw !== undefined && described.raw !== null)
        {
            if (handle.bit !== null)
            {
                on = (Number(described.raw) & handle.bit) !== 0;
                text = on ? 'ON' : 'OFF';
            }
            else if (described.enums)
            {
                text = String(described.value);
                // Whether "on" means raw===0 or raw!==0 is not a safe
                // assumption -- din_emcystop/din_ocur's enum is "0=Error,
                // 1=Ok, 2=na" (backwards from the "0=Off, 1=On" shape most
                // digital inputs use, matching how they're pulled up in
                // stm32-sine's digio_prj.h). Resolving by the label's own
                // text instead of the raw value's index handles this and
                // every other enum's polarity correctly without needing to
                // special-case any specific param name -- see
                // instruments._isNeutralLabel()'s own comment.
                on = !instruments._isNeutralLabel(text);
            }
            else
            {
                on = Number(described.raw) !== 0;
                text = on ? 'ON' : 'OFF';
            }
        }

        // Explicit per-widget color wins; otherwise fall back to the
        // semantic-based default this already had (fault -> red, else -> blue).
        var color = handle.color || (described.semantic === 'fault' ? 'red' : 'blue');

        if (handle.variant === 'telltale')
        {
            handle.badge.classList.toggle('on', on);
            handle.badge.classList.remove('color-green', 'color-blue', 'color-amber', 'color-red');
            if (on) handle.badge.classList.add('color-' + color);
            return;
        }

        handle.led.classList.toggle('on', on);
        handle.led.classList.remove('color-green', 'color-blue', 'color-amber', 'color-red');
        if (on) handle.led.classList.add('color-' + color);
        handle.label.textContent = text;
    },

    destroy: function() {}
};

// ---------------------------------------------------------------------
// Throttle Channel (mode-aware) -- covers both "pot" (channel 1) and "pot2"
// (channel 2) from one renderer, distinguished by def.params.channel. Both
// need an extra "potmode" subscription beyond the standard single-name one:
// per docstrings.js's potmode enum (verified against stm32-sine), channel 1
// is consistently the accelerator pedal except in CAN/CANDual (command
// comes over CAN instead), while channel 2's role genuinely differs by
// mode -- regen-level dial in SingleRegen, a second throttle channel in
// DualChannel, unused in CAN/CANDual, the bidirectional command itself in
// BiDir/CANBiDir. Every other renderer here is statically bound to one
// param with a fixed label; these two manage extra subscriptions (potmode,
// and potnom for channel 2 -- see this renderer's _refresh() for why
// potnom, not regenpreset) on top of the standard one.
// ---------------------------------------------------------------------
instruments.renderers.throttlemode = {
    label: 'Throttle Channel (mode-aware)',
    configFields: [
        { key: 'channel', label: 'Pot channel', type: 'select', options: [
            { value: '1', label: 'Pot 1 (accelerator pedal)' },
            { value: '2', label: 'Pot 2 (role depends on potmode)' }
        ] }
    ],

    create: function(el, def)
    {
        var channel = Number(def.params.channel) === 2 ? 2 : 1;
        var paramName = channel === 2 ? 'pot2' : 'pot';
        var described = instruments.describeParam(paramName);
        var titleEl = instruments._buildTitle(def, described);
        el.appendChild(titleEl);

        // Reuses Centered-Bar's track/fill CSS, but left-anchored (no zero
        // mark, no "negative" fill color) -- pot/pot2 and the derived
        // "Regen Level" magnitude are all naturally 0-start ranges
        // (potmin..potmax, or 0-100% regen intensity), not a zero-centered
        // bidirectional quantity like idc/potnom itself.
        var track = document.createElement('div');
        track.className = 'instrument-centerbar-track';
        var fill = document.createElement('div');
        fill.className = 'instrument-centerbar-fill positive';
        fill.style.left = '0%';
        track.appendChild(fill);
        el.appendChild(track);

        var row = document.createElement('div');
        row.className = 'instrument-value-row';
        var valueEl = document.createElement('span');
        valueEl.className = 'instrument-value';
        var unitEl = document.createElement('span');
        unitEl.className = 'instrument-unit';
        row.appendChild(valueEl);
        row.appendChild(unitEl);
        el.appendChild(row);

        var handle = {
            valueEl: valueEl, unitEl: unitEl, titleEl: titleEl, fill: fill, channel: channel,
            potVal: described, potmode: null, potnom: null,
            unsubPotmode: null, unsubPotnom: null
        };
        instruments.renderers.throttlemode._subscribeExtras(handle);
        instruments.renderers.throttlemode._refresh(handle);
        return handle;
    },

    update: function(handle, described)
    {
        handle.potVal = described;
        instruments.renderers.throttlemode._refresh(handle);
    },

    /** @brief potmode (and, for channel 2, potnom) are extra subscriptions
     * this renderer manages itself (pot/pot2 rides the standard per-widget
     * subscription like every other renderer) -- pause()/resume() are
     * optional hooks instruments.pause()/resume() call for every widget's
     * renderer, the same tab-leave/tab-enter guard the standard subscription
     * already had. Without these, navigating away left them subscribed
     * forever, keeping datastore.subscribers non-empty and the entire fast
     * loop running indefinitely on every other tab. */
    pause: function(handle)
    {
        if (handle.unsubPotmode) { handle.unsubPotmode(); handle.unsubPotmode = null; }
        if (handle.unsubPotnom) { handle.unsubPotnom(); handle.unsubPotnom = null; }
    },

    resume: function(handle)
    {
        instruments.renderers.throttlemode._subscribeExtras(handle);
    },

    destroy: function(handle)
    {
        instruments.renderers.throttlemode.pause(handle);
    },

    _subscribeExtras: function(handle)
    {
        if (!handle.unsubPotmode)
        {
            handle.unsubPotmode = datastore.subscribe('potmode', function(d) {
                handle.potmode = d;
                instruments.renderers.throttlemode._refresh(handle);
            });
        }
        // potnom, not regenpreset -- see this function's own comment below
        // for why. Only channel 2 ("Regen Level") needs it.
        if (handle.channel === 2 && !handle.unsubPotnom)
        {
            handle.unsubPotnom = datastore.subscribe('potnom', function(d) {
                handle.potnom = d;
                instruments.renderers.throttlemode._refresh(handle);
            });
        }
    },

    /** @brief pure decision: given the current mode/pot/potnom state, what
     * should this widget show right now? Returns {displayTitle, described}
     * -- no DOM access, so the mode-branching logic can be read (and, if
     * this project ever adds tests, tested) independently of how it gets
     * painted -- see _paint() below for the rendering side.
     *
     * potmode's own numeric values (per docstrings.js's enum text, verified
     * against stm32-sine): 0=SingleRegen, 1=DualChannel, 2=CAN, 3=CANDual,
     * 4=BiDir, 6=CANBiDir -- i.e. potmode is a bitmask (POTMODE_DUALCHANNEL=1,
     * POTMODE_CAN=2, POTMODE_BIDIR=4), not a plain enum, confirmed against
     * param_prj.h. Falls back to a generic label if potmode hasn't loaded
     * yet or isn't one of the recognized values, rather than guessing.
     *
     * "Regen Level" is derived from potnom, NOT regenpreset. regenpreset
     * (pot2nom) is just the dial position -- how deep regen is configured to
     * go, a near-static setting -- confirmed in both stm32-sine's
     * vehiclecontrol.cpp and the simulator's simulate.cpp that it does NOT
     * move during a brake or lift-off event. The thing that actually swings
     * during those events is potnom (Torque Command) going negative --
     * confirmed in Throttle::CalcThrottle() (brake pedal forces potnom to a
     * negative value scaled off brakeregen; lift-off below the regen
     * threshold drives it negative too, scaled off offthrotregen). So
     * "Regen Level" here is just potnom's negative magnitude, expressed as
     * a positive 0-100% "how hard is regen pulling right now" reading -- 0
     * whenever potnom is >= 0 (not regenerating).
     *
     * Only meaningful in modes where potnom actually goes through
     * CalcThrottle()'s regen branches: 0 (SingleRegen), 2/3 (CAN, CANDual).
     * NOT mode 1 (DualChannel -- pot2 is a second throttle channel there,
     * unrelated to regen) or 4/6 (BiDir -- CalcThrottleBiDir() is a
     * completely separate code path that doesn't represent braking as a
     * negative potnom the same way, direction is encoded via seldir
     * instead). Those modes keep showing raw pot2 as before. */
    _decideDisplay: function(handle)
    {
        var modeVal = handle.potmode && handle.potmode.exists ? Number(handle.potmode.raw) : null;
        // SingleRegen, CAN, CANDual -- the three modes where potnom actually
        // goes through CalcThrottle()'s regen branches.
        var regenRelevantMode = modeVal === 0 || modeVal === 2 || modeVal === 3;

        if (handle.channel === 1)
        {
            return {
                described: handle.potVal,
                displayTitle: (modeVal === 2 || modeVal === 3) ? 'Throttle (Unused in CAN Mode)' : 'Throttle'
            };
        }

        if (regenRelevantMode && handle.potnom && handle.potnom.exists)
        {
            var regenRaw = handle.potnom.raw < 0 ? -handle.potnom.raw : 0;
            return {
                displayTitle: 'Regen Level',
                // name is deliberately NOT "potnom" -- described.name shows
                // up verbatim in the info tooltip's raw-value line ("name =
                // raw"), and this value is potnom's negated magnitude, not
                // its actual (signed) reading -- "potnom = 45.23" would
                // misleadingly imply potnom itself reads +45.23 when it's
                // really -45.23.
                described: {
                    name: 'regen_level', value: regenRaw, raw: regenRaw, unit: '%', min: 0, max: 100,
                    safeMin: undefined, safeMax: undefined, enums: null, isBitmask: false, isparam: false,
                    category: handle.potnom.category || '',
                    docstring: 'Live regen intensity, not a setting -- how hard regen braking is currently pulling. Derived from Torque Command (potnom) going negative (per Throttle::CalcThrottle()): 0% means no regen is happening right now, whether from lift-off or the brake pedal.',
                    semantic: null, exists: true
                }
            };
        }

        // Falls through here either because this mode never drives potnom
        // through a regen branch (1, 4, 6 -- see comment above), or because
        // it does (regenRelevantMode) but potnom just hasn't loaded/arrived
        // yet -- same CAN-mode labels as before for that transient case.
        var displayTitle;
        if (modeVal === 1) displayTitle = 'Pot 2 (2nd Throttle)';
        else if (modeVal === 4 || modeVal === 6) displayTitle = 'Pot 2 (Bidirectional)';
        else if (modeVal === 2 || modeVal === 3) displayTitle = 'Pot 2 (Unused in CAN Mode)';
        else displayTitle = 'Pot 2 (raw)';
        return { described: handle.potVal, displayTitle: displayTitle };
    },

    /** @brief paints handle's DOM (title, bar fill, value/unit text, info
     * icon) from a _decideDisplay() result -- no mode-branching logic of
     * its own, just rendering. */
    _paint: function(handle, decision)
    {
        var displayTitle = decision.displayTitle, described = decision.described;

        // titleEl's structure (leading text node + info icon -- see
        // _buildTitle()) is built once at create() time; only the text
        // node's content needs to change when the mode-derived label does.
        var titleEl = handle.titleEl;
        if (titleEl.firstChild && titleEl.firstChild.nodeType === Node.TEXT_NODE) titleEl.firstChild.textContent = displayTitle;

        if (!described || !described.exists)
        {
            handle.valueEl.textContent = '--';
            handle.unitEl.textContent = 'n/a';
            handle.fill.style.width = '0%';
            return;
        }

        // The bar fill's WIDTH is clamped to 0-100% -- a CSS width can't
        // sensibly be negative or over 100%, so this is a pure rendering
        // necessity, not a data decision. rawPct (below) is the same
        // percentage UNclamped -- used for the text number instead, so
        // nothing about the actual data is hidden even while the bar
        // itself can only ever show "empty"/"full" at the edges.
        var hasRange = isFinite(described.min) && isFinite(described.max) && described.max > described.min && typeof described.raw === 'number';
        var rawPct = hasRange ? ((described.raw - described.min) / (described.max - described.min)) * 100 : null;
        handle.fill.style.width = (rawPct !== null ? Math.max(0, Math.min(100, rawPct)) : 0) + '%';

        // Raw ADC digit counts (unit "dig") aren't meaningful to look at
        // directly -- normalize to that same 0-100%-of-range position
        // instead, matching how Torque Command/Regen Level already read as
        // plain percentages. UNLIKE idc/udc (where a reading beyond the
        // configured limit is a real, meaningful over-range event worth
        // showing), this IS clamped to 0-100 -- confirmed against
        // stm32-sine's Throttle::CheckAndLimitRange(): potmin/potmax aren't
        // a soft derating threshold, they're the pedal's own calibrated
        // travel endpoints, and the firmware always clamps the stored pot
        // value into that range itself (POT_SLACK only widens the window
        // used to detect a disconnected/miscalibrated pot as a fault, it
        // never lets an in-range signal read past 100%). The raw digit
        // count itself is still available via the info icon's tooltip
        // ("pot = 3770.41").
        if (described.unit === 'dig' && rawPct !== null)
        {
            handle.valueEl.textContent = instruments.formatNumber(Math.max(0, Math.min(100, rawPct)));
            handle.unitEl.textContent = '%';
        }
        else
        {
            handle.valueEl.textContent = (typeof described.value === 'number')
                ? instruments.formatNumber(described.value)
                : String(described.value);
            handle.unitEl.textContent = described.unit || '';
        }
        if (titleEl._infoIcon) instruments._refreshInfoIcon(titleEl._infoIcon, described);
    },

    _refresh: function(handle)
    {
        instruments.renderers.throttlemode._paint(handle, instruments.renderers.throttlemode._decideDisplay(handle));
    }
};

// ---------------------------------------------------------------------
// Error State -- NOT a named param like every other renderer here: reflects
// the raw "errors" terminal command (PROTOCOL.md), the same source the
// Dashboard tab's "Inverter messages" box uses. Complementary to the Value
// renderer's Last Error widget: lasterr is a latched fault memory, this
// clears the moment the condition resolves. Polls independently on its own
// timer rather than riding the datastore's param-name-based fast loop,
// since "errors" isn't a param and can't be batched into a "stream"/"get"
// request.
//
// Deliberately doesn't color-code "ok" vs. an actual fault the way Last
// Error does -- the exact wording of the "ok" case isn't confirmed anywhere
// (PROTOCOL.md only describes it in prose), and guessing at a string match
// risks an inverted assumption. Shows the raw reply plainly; revisit once
// the exact string is confirmed against real firmware output.
// ---------------------------------------------------------------------
instruments.renderers.errorstate = {
    label: 'Current Errors',
    pollIntervalMs: 3000,

    create: function(el, def)
    {
        var placeholder = {
            name: 'errors', value: '--', raw: '--', unit: '', enums: null, semantic: null, exists: false,
            docstring: 'Currently active error state(s) from the connected device\'s "errors" command (PROTOCOL.md), or a message indicating none. Unlike Last Error, this clears as soon as the condition resolves.'
        };
        var titleEl = instruments._buildTitle(def, placeholder);
        el.appendChild(titleEl);

        var row = document.createElement('div');
        row.className = 'instrument-value-row';
        var valueEl = document.createElement('span');
        valueEl.className = 'instrument-value';
        row.appendChild(valueEl);
        el.appendChild(row);

        var handle = { valueEl: valueEl, titleEl: titleEl, timer: null, active: true };
        instruments.renderers.errorstate._poll(handle);
        return handle;
    },

    update: function() {}, // no per-name subscription -- see create()'s own polling timer

    /** @brief pause()/resume() are optional hooks instruments.pause()/
     * resume() calls for every widget's renderer -- the same tab-leave/
     * tab-enter guard the standard per-name subscription already had.
     * Without these, this renderer's self-recursing setTimeout would keep
     * firing "errors" every pollIntervalMs even after navigating away, since
     * only destroy() (permanent widget removal) stops it, and pause() never
     * calls destroy() -- pause/resume must stay non-destructive so returning
     * to the tab doesn't need to rebuild anything. */
    pause: function(handle)
    {
        handle.active = false;
        clearTimeout(handle.timer);
    },

    resume: function(handle)
    {
        if (handle.active) return;
        handle.active = true;
        instruments.renderers.errorstate._poll(handle);
    },

    destroy: function(handle)
    {
        instruments.renderers.errorstate.pause(handle);
    },

    _poll: function(handle)
    {
        if (!handle.active) return;
        inverter.sendCmd('errors', function(reply)
        {
            if (!handle.active) return;

            var text = (reply || '').trim() || '--';
            handle.valueEl.textContent = text;

            var described = {
                name: 'errors', value: text, raw: text, unit: '', enums: null, semantic: null, exists: true,
                docstring: 'Currently active error state(s) from the connected device\'s "errors" command (PROTOCOL.md), or a message indicating none. Unlike Last Error, this clears as soon as the condition resolves.'
            };
            if (handle.titleEl._infoIcon) instruments._refreshInfoIcon(handle.titleEl._infoIcon, described);

            handle.timer = setTimeout(function() {
                instruments.renderers.errorstate._poll(handle);
            }, instruments.renderers.errorstate.pollIntervalMs);
        });
    }
};
