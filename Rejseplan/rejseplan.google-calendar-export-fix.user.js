// ==UserScript==
// @name         Rejseplanen - Google Calendar Export Fix
// @namespace    https://mathemaniac.org/
// @version      1.0.0
// @description  Fixes the missing URL encoding in Google Calendar exports on Rejseplan.dk, that causes all newlines to be lost.
// @match        https://rejseplan.dk/*
// @match        https://www.rejseplan.dk/*
// @run-at       document-start
// @grant        none
// @license      MIT
// @copyright    2026, Sebastian Paaske Tørholm
// ==/UserScript==

/* jshint -W097 */
'use strict';

const originalOpen = window.open;

function fixCalendarUrl(url) {
    if (typeof url !== "string" || !url.startsWith("https://www.google.com/calendar/render?")) {
        return url;
    }

    const start = url.indexOf("&details=");
    const end = url.lastIndexOf("&dates=");

    if (start === -1 || end <= start) {
        return url;
    }

    const valueStart = start + "&details=".length;
    const details = url.slice(valueStart, end);

    // Already encoded, or no line breaks to fix.
    if (!/[\r\n]/.test(details)) {
        return url;
    }

    console.info(
        "[Rejseplanen] Fixed Google Calendar export."
    );

    const fixedUrl = (
        url.slice(0, valueStart) +
        encodeURIComponent(details) +
        url.slice(end)
    );

    return fixedUrl;
}

window.open = function (url, ...args) {
    return Reflect.apply(originalOpen, this, [
        fixCalendarUrl(url),
        ...args
    ]);
};
