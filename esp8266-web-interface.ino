/* 
  FSWebServer - Example WebServer with SPIFFS backend for esp8266
  Copyright (c) 2015 Hristo Gochkov. All rights reserved.
  This file is part of the ESP8266WebServer library for Arduino environment.
 
  This library is free software; you can redistribute it and/or
  modify it under the terms of the GNU Lesser General Public
  License as published by the Free Software Foundation; either
  version 2.1 of the License, or (at your option) any later version.
  This library is distributed in the hope that it will be useful,
  but WITHOUT ANY WARRANTY; without even the implied warranty of
  MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the GNU
  Lesser General Public License for more details.
  You should have received a copy of the GNU Lesser General Public
  License along with this library; if not, write to the Free Software
  Foundation, Inc., 51 Franklin St, Fifth Floor, Boston, MA  02110-1301  USA
  
  upload the contents of the data folder with MkSPIFFS Tool ("ESP8266 Sketch Data Upload" in Tools menu in Arduino IDE)
  or you can upload the contents of a folder if you CD in that folder and run the following command:
  for file in `ls -A1`; do curl -F "file=@$PWD/$file" esp8266fs.local/edit; done
  
  access the sample web page at http://esp8266fs.local
  edit the page by going to http://esp8266fs.local/edit
*/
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
#include <ESP8266WiFi.h>
#include <WiFiClient.h>
#include <ESP8266WebServer.h>
#include <ESP8266HTTPUpdateServer.h>
#include <ESP8266mDNS.h>
#include <ArduinoOTA.h>
#include <FS.h>
#include <Ticker.h>

#define DBG_OUTPUT_PORT Serial

const char* host = "inverter";
bool fastUart = false;
bool fastUartAvailable = true;

// Consecutive sendCommand() calls (in handleCommand() only) whose echo came
// back empty/mismatched -- i.e. the link looks broken at the current baud,
// not just "this particular command had nothing to report". Reset to 0 on
// any good echo. See handleCommand()'s use of COMM_FAILURE_THRESHOLD.
uint8_t consecutiveCommFailures = 0;
const uint8_t COMM_FAILURE_THRESHOLD = 3;

// Deferred AP reconfiguration: applying WiFi.softAP() immediately deauthenticates
// the very client whose request is asking for the change, so the confirmation
// response has to have a real chance to be transmitted and acknowledged first.
// A single blocking delay() in the request handler isn't enough time for that on
// real hardware, so the actual change is applied a couple of seconds later from
// loop(), after several more handleClient()/background WiFi ticks have run.
bool pendingApChange = false;
String pendingApSSID;
String pendingApPW;
unsigned long pendingApChangeAtMillis = 0;
#define AP_CHANGE_DELAY_MS 2500UL

ESP8266WebServer server(80);
ESP8266HTTPUpdateServer updater;
//holds the current upload
File fsUploadFile;
Ticker sta_tick;

//SWD over ESP8266
/*
  https://github.com/scanlime/esp8266-arm-swd
*/
#include "src/arm_debug.h"
#include <StreamString.h>
uint32_t addr = 0x08000000;
uint32_t addrEnd = 0x0801ffff;
const uint8_t swd_clock_pin = 4; //GPIO4 (D2)
const uint8_t swd_data_pin = 5; //GPIO5 (D1)
ARMDebug swd(swd_clock_pin, swd_data_pin, ARMDebug::LOG_NONE);

//format bytes
String formatBytes(size_t bytes){
  if (bytes < 1024){
    return String(bytes)+"B";
  } else if(bytes < (1024 * 1024)){
    return String(bytes/1024.0)+"KB";
  } else if(bytes < (1024 * 1024 * 1024)){
    return String(bytes/1024.0/1024.0)+"MB";
  } else {
    return String(bytes/1024.0/1024.0/1024.0)+"GB";
  }
}

// CACHE VERSIONING
// data/.cache-version holds "<build_epoch>_vN". build_epoch is written fresh by
// scripts/generate_cache_version.py before every build (never hand-edited or
// tracked in git); N is a mutation counter this firmware increments whenever a
// file is uploaded/deleted/created through /edit, so a runtime file replacement
// busts caches too, not just a fresh flash. index.html itself is a plain static
// file with no version baked into it -- assetloader.js (see handleAssetLoader())
// carries this value instead, and resolves every data-src/data-href element in
// index.html to it at load time. Any URL that ends up with a "?v=" argument
// gets a long-lived Cache-Control header, since the URL itself is what
// invalidates the cache -- not scoped to index.html's assets specifically.
const char* CACHE_VERSION_PATH = "/.cache-version";
const char* CACHE_VERSION_PLACEHOLDER = "__CACHE_VERSION__";

// Format is "<digits>_v<digits>" -- checks the whole shape, not just "is it present",
// since SPIFFS writes aren't atomic and a power loss mid-write to this file could
// leave it non-empty but truncated/garbled rather than cleanly missing.
bool isValidCacheVersion(const String& v){
  int sep = v.indexOf("_v");
  if(sep <= 0) return false;
  String epochPart = v.substring(0, sep);
  String counterPart = v.substring(sep + 2);
  if(counterPart.length() == 0) return false;
  for(unsigned int i = 0; i < epochPart.length(); i++)
    if(!isDigit(epochPart[i])) return false;
  for(unsigned int i = 0; i < counterPart.length(); i++)
    if(!isDigit(counterPart[i])) return false;
  return true;
}

String readCacheVersion(){
  File f = SPIFFS.open(CACHE_VERSION_PATH, "r");
  String v = f ? f.readString() : String();
  if(f) f.close();
  v.trim();
  // Missing, empty, or malformed (partial write, corruption, etc.) all mean our
  // own versioning is broken -- a fixed fallback like "0_v0" would be worse than
  // no caching at all, since every request would resolve to the same value and
  // get cached forever (immutable, 1-year max-age), silently locking in stale
  // content across any real changes that happen while it's broken. millis()
  // changes on every call, so this instead makes every request effectively
  // uncacheable until the file is restored -- degrading back to today's "no
  // caching" baseline rather than to something actively wrong.
  if(!isValidCacheVersion(v)) return "nocache-" + String(millis());
  return v;
}

void bumpCacheVersion(){
  String current = readCacheVersion();
  String epochPart;
  long n;
  if(isValidCacheVersion(current)){
    int sep = current.indexOf("_v");
    epochPart = current.substring(0, sep);
    n = current.substring(sep + 2).toInt();
  } else {
    // current is one of readCacheVersion()'s own "nocache-<millis>" fallbacks
    // (or otherwise unparseable) -- start a fresh, well-formed lineage instead
    // of appending "_v1" onto text that would never pass validation, which
    // would leave versioning permanently stuck in the degraded no-caching state
    // even after a successful write.
    epochPart = String(millis());
    n = 0;
  }
  n++;
  File f = SPIFFS.open(CACHE_VERSION_PATH, "w");
  if(f){
    f.print(epochPart + "_v" + String(n));
    f.close();
  }
}

// index.html no longer carries the cache version itself (see handleFileRead()
// -- it's a plain static file now, gzippable/raw-streamed like everything
// else). Every data-src/data-href element in it gets resolved at load time by
// assetloader.js, which needs the current version -- this serves that file
// with __CACHE_VERSION__ substituted in, generated fresh on every request
// (never written to SPIFFS) since it's small enough that redoing this per
// request costs nothing, unlike the ~25KB index.html this replaced doing the
// same trick for.
void handleAssetLoader(){
  server.client().setNoDelay(1);

  // Must always be checked against the current version -- it's the one file
  // that always has to reflect it, same reasoning as .cache-version itself --
  // but "always checked" isn't "always re-sent in full": .cache-version's own
  // value is already the right validator (no per-file hashing needed, and
  // it's exactly what this substitutes into itself below), so a client that
  // already has the current version gets a bare 304 instead of paying for
  // the full body again. Cache-Control is "no-cache" (revalidate every use),
  // not "no-store" (never keep a copy at all) -- no-store would give the
  // client nothing to send an If-None-Match for next time, defeating this
  // entirely.
  String version = readCacheVersion();
  String etag = "\"" + version + "\"";
  server.sendHeader("Cache-Control", "no-cache");
  server.sendHeader("ETag", etag);
  if(server.header("If-None-Match") == etag){
    server.send(304, "application/javascript", "");
    return;
  }

  File file = SPIFFS.open("/assetloader.js", "r");
  if(!file) {server.send(404, "text/plain", "FileNotFound"); return;}
  String content = file.readString();
  file.close();
  content.replace(CACHE_VERSION_PLACEHOLDER, version);
  server.send(200, "application/javascript", content);
}

String getContentType(String filename){
  if(server.hasArg("download")) return "application/octet-stream";
  else if(filename.endsWith(".htm")) return "text/html";
  else if(filename.endsWith(".html")) return "text/html";
  else if(filename.endsWith(".css")) return "text/css";
  else if(filename.endsWith(".js")) return "application/javascript";
  else if(filename.endsWith(".png")) return "image/png";
  else if(filename.endsWith(".gif")) return "image/gif";
  else if(filename.endsWith(".jpg")) return "image/jpeg";
  else if(filename.endsWith(".svg")) return "image/svg+xml";
  else if(filename.endsWith(".ico")) return "image/x-icon";
  else if(filename.endsWith(".xml")) return "text/xml";
  else if(filename.endsWith(".pdf")) return "application/x-pdf";
  else if(filename.endsWith(".zip")) return "application/x-zip";
  else if(filename.endsWith(".gz")) return "application/x-gzip";
  return "text/plain";
}

bool handleFileRead(String path){
  // Must be set here, not in setup(): server.client() before a request is
  // actually in flight refers to an empty placeholder connection, so
  // setNoDelay() called any earlier is a silent no-op.
  server.client().setNoDelay(1);

  //DBG_OUTPUT_PORT.println("handleFileRead: " + path);
  if(path.endsWith("/")) path += "index.html";
  String filename = path.substring(path.lastIndexOf('/') + 1);
  String contentType = getContentType(path);

  // index.html used to carry a __CACHE_VERSION__ placeholder in its asset URLs
  // and need per-request read+substitute (see assetloader.js and its own
  // handler below for where that moved to) -- now it's a plain static file
  // like everything else, served through the same path as any other asset,
  // including the pre-gzipped .gz sibling below.
  String pathWithGz = path + ".gz";
  if(SPIFFS.exists(pathWithGz) || SPIFFS.exists(path)){
    if(SPIFFS.exists(pathWithGz))
      path += ".gz";
    if(server.hasArg("download"))
      server.sendHeader("Content-Disposition", "attachment; filename=\"" + filename + "\"");
    // The presence of a "v" argument means this request came from a
    // ?v=<cache version> URL, which only ever changes when the file's
    // content does -- safe to cache aggressively. .cache-version itself is the
    // one specific exception: it's the mutable source of truth this whole
    // scheme reads from, so it must always be treated as fresh, never handed
    // a long-lived cache header. This is scoped to that exact filename, not
    // dotfiles in general -- any other file, dotfile or not, still gets the
    // standard caching/cache-busting treatment above.
    if(server.hasArg("v") && filename != ".cache-version"){
      server.sendHeader("Cache-Control", "public, max-age=31536000, immutable");
    } else if(filename != ".cache-version"){
      // No "?v=" means this wasn't reached through one of assetloader.js's
      // own cache-busted URLs -- index.html above all, since nothing has run
      // yet at the point it's requested to add one. Previously this sent no
      // cache directive at all here, leaving it to each browser's own
      // heuristics -- the same category of bug already found and fixed for
      // /cmd's polling responses. ETag against .cache-version instead (see
      // handleAssetLoader()'s matching comment for why that value, and why
      // Cache-Control is "no-cache" here, not "no-store").
      String etag = "\"" + readCacheVersion() + "\"";
      server.sendHeader("Cache-Control", "no-cache");
      server.sendHeader("ETag", etag);
      if(server.header("If-None-Match") == etag){
        server.send(304, contentType, "");
        return true;
      }
    }
    File file = SPIFFS.open(path, "r");
    size_t sent = server.streamFile(file, contentType);
    file.close();
    return true;
  }

  // subscription.js only exists once a user has actually subscribed to a
  // Parameter Database set -- see ui.js's parameterDatabaseSaveSubscription()/
  // parameterDatabaseCancelSubscription(), which create/delete it through
  // this same /edit mechanism (handleFileUpload()/handleFileDelete(), both of
  // which already call bumpCacheVersion()). Absent is the normal, expected
  // state for most installs, not an error -- without this, every single page
  // load wastes a request and a 404 on a file that's supposed to be missing.
  // Returning an empty body with the same long-lived Cache-Control real
  // assets get (the request already carries "?v=" from assetloader.js) means
  // that cost is paid at most once per cache-version, not once per load.
  // Safe at the JS level regardless: index.js's top-level "var subscription;"
  // already makes every consumer treat a 404 and an empty response
  // identically -- both leave `subscription` undefined.
  if(filename == "subscription.js"){
    if(server.hasArg("v"))
      server.sendHeader("Cache-Control", "public, max-age=31536000, immutable");
    server.send(200, "application/javascript", "");
    return true;
  }

  return false;
}

// Removes a stale .gz sibling after `path`'s uncompressed content changes or
// is deleted, so handleFileRead()'s .gz-preferring lookup (SPIFFS.exists(gz)
// || SPIFFS.exists(plain)) can't keep serving mismatched compressed content,
// or keep "deleting" a file only for its .gz copy to still be served. Falls
// back to serving the fresh uncompressed file (or nothing, if deleted) until
// a matching .gz is provided again -- e.g. the next full build+upload, or a
// companion .gz upload via the same mechanism upload.sh's full data/* sync
// already uses. Skipped when `path` itself already ends in ".gz" -- uploading
// a real .gz directly (as that same full sync does) shouldn't cascade into
// looking for a nonsensical ".gz.gz".
void removeStaleGz(String path){
  if(path.endsWith(".gz")) return;
  String gzPath = path + ".gz";
  if(SPIFFS.exists(gzPath)){
    SPIFFS.remove(gzPath);
    //DBG_OUTPUT_PORT.println("removeStaleGz: removed stale " + gzPath);
  }
}

void handleFileUpload(){
  if(server.uri() != "/edit") return;
  HTTPUpload& upload = server.upload();
  if(upload.status == UPLOAD_FILE_START){
    String filename = upload.filename;
    if(!filename.startsWith("/")) filename = "/"+filename;
    //DBG_OUTPUT_PORT.print("handleFileUpload Name: "); DBG_OUTPUT_PORT.println(filename);
    fsUploadFile = SPIFFS.open(filename, "w");
    filename = String();
  } else if(upload.status == UPLOAD_FILE_WRITE){
    //DBG_OUTPUT_PORT.print("handleFileUpload Data: "); DBG_OUTPUT_PORT.println(upload.currentSize);
    if(fsUploadFile)
      fsUploadFile.write(upload.buf, upload.currentSize);
  } else if(upload.status == UPLOAD_FILE_END){
    if(fsUploadFile){
      String path = String(fsUploadFile.name());
      fsUploadFile.close();
      removeStaleGz(path);
      bumpCacheVersion();
    }
    //DBG_OUTPUT_PORT.print("handleFileUpload Size: "); DBG_OUTPUT_PORT.println(upload.totalSize);
  } else if(upload.status == UPLOAD_FILE_ABORTED){
    // Client disconnected mid-upload (weak WiFi dropping out is exactly the kind
    // of thing that causes this) -- without this, fsUploadFile stays open forever,
    // since UPLOAD_FILE_END never fires for an aborted transfer.
    if(fsUploadFile)
      fsUploadFile.close();
  }
}

void handleFileDelete(){
  if(server.args() == 0) return server.send(500, "text/plain", "BAD ARGS");
  String path = server.arg(0);
  //DBG_OUTPUT_PORT.println("handleFileDelete: " + path);
  if(path == "/")
    return server.send(500, "text/plain", "BAD PATH");
  if(!SPIFFS.exists(path))
    return server.send(404, "text/plain", "FileNotFound");
  SPIFFS.remove(path);
  removeStaleGz(path);
  bumpCacheVersion();
  server.send(200, "text/plain", "");
  path = String();
}

void handleFileCreate(){
  if(server.args() == 0)
    return server.send(500, "text/plain", "BAD ARGS");
  String path = server.arg(0);
  //DBG_OUTPUT_PORT.println("handleFileCreate: " + path);
  if(path == "/")
    return server.send(500, "text/plain", "BAD PATH");
  if(SPIFFS.exists(path))
    return server.send(500, "text/plain", "FILE EXISTS");
  File file = SPIFFS.open(path, "w");
  if(file){
    file.close();
    // Cleans up an orphaned .gz left over from before this existed, or from
    // a file of the same name having been deleted and recreated -- unlikely
    // in practice since SPIFFS.exists(path) above already guards against
    // recreating an existing file, but a stale .gz can still be around if
    // only the plain file was ever removed.
    removeStaleGz(path);
    bumpCacheVersion();
  }
  else
    return server.send(500, "text/plain", "CREATE FAILED");
  server.send(200, "text/plain", "");
  path = String();
}

void handleFileList() {
  String path = "/";
  if(server.hasArg("dir"))
    path = server.arg("dir");
  //DBG_OUTPUT_PORT.println("handleFileList: " + path);
  Dir dir = SPIFFS.openDir(path);
  path = String();

  String output = "[";
  while(dir.next()){
    File entry = dir.openFile("r");
    if (output != "[") output += ',';
    bool isDir = false;
    output += "{\"type\":\"";
    output += (isDir)?"dir":"file";
    output += "\",\"name\":\"";
    output += String(entry.name()).substring(1);
    output += "\"}";
    entry.close();
  }
  
  output += "]";
  server.send(200, "text/json", output);
}

// Returns the echoed command line (PROTOCOL.md: "Commands must be echoed
// back to the ESP8266"). On a healthy link at the current baud this equals
// cmd exactly; empty (timeout) or anything else indicates the link is
// broken/mismatched right now, independent of whatever response follows.
static String sendCommand(String cmd)
{
  Serial.print("\n");
  delay(1);
  while(Serial.available())
    Serial.read(); //flush all previous output
  Serial.print(cmd);
  Serial.print("\n");
  return Serial.readStringUntil('\n'); //echo
}

static void handleCommand() {
  // See handleFileRead() for why this can't live in setup() instead.
  server.client().setNoDelay(1);

  const int cmdBufSize = 128;
  if(!server.hasArg("cmd")) {server.send(500, "text/plain", "BAD ARGS"); return;}

  String cmd = server.arg("cmd").substring(0, cmdBufSize);
  int repeat = 0;
  char buffer[255];
  size_t len = 0;

  if (server.hasArg("repeat"))
    repeat = server.arg("repeat").toInt();

  if (!fastUart && fastUartAvailable)
  {
    sendCommand("fastuart");
    // Response format differs across openinverter firmware versions -- some
    // (current libopeninv, e.g. stm32-sine) prefix a blank line before "OK",
    // older ones (e.g. stm32-island's pinned libopeninv, stm32-charger) send
    // "OK" immediately. Per PROTOCOL.md, fastuart's success response "must
    // begin OK".
    //
    // Read one line; if it comes back blank, that's the current-libopeninv
    // leading blank line -- but only chase a second line if Serial.available()
    // shows more is already arriving, so genuine silence (no peer there)
    // resolves in one read instead of two. readStringUntil('\n') returns as
    // soon as an actual line shows up, unlike Serial.readString() which
    // always waits out the full remaining timeout even after "OK" has
    // already fully arrived -- wasted time on the common success path.
    String response = Serial.readStringUntil('\n');
    response.trim();
    if (response.length() == 0 && Serial.available())
      response = Serial.readStringUntil('\n');
    response.trim();

    // Firmware that doesn't support fastuart at all responds either
    // "fastuart not available" (current libopeninv, when explicitly disabled
    // -- e.g. stm32-vcu in RS232 mode) or the generic "Unknown command
    // sequence" (older firmware that never registered the command) -- either
    // means stop retrying every request. Empty/timeout means the peer just
    // isn't there yet (e.g. not powered on before the ESP), so fastUart and
    // fastUartAvailable are both left as-is and the next poll retries the
    // whole handshake -- that's what makes this boot-order independent.
    if (response.startsWith("OK"))
    {
      Serial.begin(921600);
      fastUart = true;
      consecutiveCommFailures = 0;
    }
    else if (response.startsWith("fastuart not available") || response.startsWith("Unknown command sequence"))
    {
      fastUartAvailable = false;
    }
  }

  String echo = sendCommand(cmd);
  if (echo == cmd)
  {
    consecutiveCommFailures = 0;
  }
  else if (fastUart && ++consecutiveCommFailures >= COMM_FAILURE_THRESHOLD)
  {
    // The link looked fine at handshake time but has now gone quiet/garbled
    // for several requests in a row -- e.g. the inverter/simulator lost
    // power or rebooted mid-session. Drop back to the default baud so the
    // *next* request re-runs the handshake above, instead of continuing to
    // talk at a baud rate the peer may no longer be listening at. A single
    // bad echo isn't enough on its own -- that's as likely to be one-off
    // line noise as an actual break, and re-handshaking costs a couple of
    // round trips that aren't worth paying for a false alarm.
    Serial.begin(115200);
    fastUart = false;
    consecutiveCommFailures = 0;
  }

  // Read the *entire* reply from Serial before doing any network I/O at all --
  // a prior version of this function called server.sendContent() (a network
  // send, which can block unpredictably on WiFi/TCP backpressure) periodically
  // in between Serial reads. That interleaving risked overflowing the ESP8266's
  // small hardware UART FIFO and silently dropping bytes mid-response while
  // nothing was calling readBytes() to drain it -- exactly the kind of thing
  // that shows up as JSON that's syntactically fine but randomly missing
  // values. Reading everything first, uninterrupted, removes that risk by
  // construction instead of just giving it more buffer headroom to survive in
  // (see setup()'s Serial.setRxBufferSize(), which is still in place too, but
  // shouldn't need to matter for this path anymore).
  //
  // Uses one bounded heap allocation rather than String's repeated-reallocation
  // "+=" (the original design) -- 20KB comfortably covers the ~18KB a full
  // "json" dump has been observed at, with headroom for it to grow.
  const size_t replyBufSize = 20480;
  char* replyBuf = (char*)malloc(replyBufSize);
  size_t replyLen = 0;

  if (replyBuf)
  {
    // Serial.readBytes() resets its own internal timeout on every byte
    // received (Stream::timedRead()), so this loop's "keep reading as long
    // as data keeps arriving" condition (len > 0) has no ceiling of its own
    // -- correct for draining a large, slow-but-genuine reply without giving
    // up early, but the same property means a link that never quite goes
    // silent could keep this loop, and the HTTP request, running forever.
    // Cap total elapsed time generously rather than removing the per-byte
    // "still receiving" check -- ~18KB at even the slower 115200 baud is
    // under 2s, and this needs margin above that to also cover a large
    // `repeat` count's multiple exchanges, not just a single json dump.
    const unsigned long replyTimeoutMs = 10000;
    unsigned long replyStart = millis();
    do {
      memset(buffer,0,sizeof(buffer));
      len = Serial.readBytes(buffer, sizeof(buffer) - 1);

      if (len > 0 && replyLen + len < replyBufSize)
      {
        memcpy(replyBuf + replyLen, buffer, len);
        replyLen += len;
      }

      if (repeat)
      {
        repeat--;
        Serial.print("!");
        Serial.readBytes(buffer, 1); //consume "!"
      }
    } while (len > 0 && millis() - replyStart < replyTimeoutMs);
  }

  server.sendHeader("Access-Control-Allow-Origin","*");
  // Same URL shape on every poll -- without this, Safari (not Chrome) was
  // caching it, serving stale spot values.
  server.sendHeader("Cache-Control", "no-store");

  // NOTE: this used to be a single length-explicit server.send(replyBuf, replyLen)
  // call -- reasoning that once the whole reply is read (and its length known)
  // before any network I/O happens, there's nothing left to "stream", so the
  // chunked machinery below was unneeded complexity left over from an earlier
  // design. Confirmed on real hardware that this reintroduced
  // ERR_CONTENT_LENGTH_MISMATCH, and dug into why: it's not that a single big
  // write blocks any differently at the socket level -- ESP8266WebServer's
  // send() and sendContent() both bottom out in the same Stream::sendGeneric()
  // loop, which already chunks by the TCP buffer's actual availableForWrite()
  // and yields every iteration regardless of how big a buffer you hand it in
  // one call. The real difference is which HTTP framing gets used:
  // setContentLength(CONTENT_LENGTH_UNKNOWN) below makes _prepareHeader() send
  // Transfer-Encoding: chunked instead of Content-Length, and each
  // sendContent() call becomes one self-delimited chunk on the wire. A
  // Content-Length response holds the entire transfer to one exact byte-count
  // promise from the first byte; if the connection ends even slightly short of
  // that for any reason, the browser's diagnosis is specifically
  // ERR_CONTENT_LENGTH_MISMATCH. Chunked framing has no such cumulative
  // promise to violate -- the same underlying interruption (root cause still
  // unconfirmed) just doesn't surface as a hard failure under it. Reverted
  // back to chunked + batched sending; the malloc'd-buffer/read-everything-
  // first part of the earlier fix is unrelated and stays as-is.
  server.setContentLength(CONTENT_LENGTH_UNKNOWN);
  server.send(200, "text/json", "");

  if (replyBuf)
  {
    // Tried collapsing this to a single sendContent(replyBuf) call, on the
    // theory (from the ERR_CONTENT_LENGTH_MISMATCH investigation above) that
    // a single big write behaves identically to several smaller ones at the
    // socket level. Confirmed on real hardware that it doesn't hold for a
    // reply this size: caused ERR_INCOMPLETE_CHUNKED_ENCODING and empty
    // replies. Back to batching -- whatever the actual constraint is (likely
    // something time/watchdog-related over the many seconds a ~18KB chunked
    // write can take as one uninterrupted call), splitting into bounded
    // pieces avoids it in practice even without fully explaining it.
    //
    // Note this batch size isn't a heap-footprint knob -- sendContent(char*)
    // is a zero-copy write regardless of string length, so it doesn't scale
    // the 20KB replyBuf allocation above either way. What it actually bounds
    // is how long any single uninterrupted write holds the connection (and
    // whatever heap/watchdog pressure that exposure window causes) before
    // control returns through sendContent(). 1024 is the value with a long
    // track record of working fine on real hardware; the failure above was
    // with no batching at all (one ~18KB write), not with 1024-byte batching.
    const size_t sendBatchSize = 1024;
    for (size_t offset = 0; offset < replyLen; offset += sendBatchSize)
    {
      size_t chunkLen = (offset + sendBatchSize <= replyLen) ? sendBatchSize : (replyLen - offset);
      char savedByte = replyBuf[offset + chunkLen];
      replyBuf[offset + chunkLen] = 0;
      server.sendContent(replyBuf + offset);
      replyBuf[offset + chunkLen] = savedByte;
    }
    free(replyBuf);
  }

  // Chunked transfer encoding (CONTENT_LENGTH_UNKNOWN above) needs an explicit
  // final empty chunk to terminate correctly.
  server.sendContent("");
}

static uint32_t crc32_word(uint32_t Crc, uint32_t Data)
{
  int i;

  Crc = Crc ^ Data;

  for(i=0; i<32; i++)
    if (Crc & 0x80000000)
      Crc = (Crc << 1) ^ 0x04C11DB7; // Polynomial used in STM32
    else
      Crc = (Crc << 1);

  return(Crc);
}

static uint32_t crc32(uint32_t* data, uint32_t len, uint32_t crc)
{
   for (uint32_t i = 0; i < len; i++)
      crc = crc32_word(crc, data[i]);
   return crc;
}


static void handleUpdate()
{
  if(!server.hasArg("step") || !server.hasArg("file")) {server.send(500, "text/plain", "BAD ARGS"); return;}

  // MAX_PAGE_SIZE_BYTES bounds a fixed-size stack buffer below -- pagesize is
  // client-supplied, and sizing a stack array directly from it (as this used to)
  // let an oversized value overflow the stack and crash the device. Resolved
  // (and clamped) before computing `pages` too: that used to run against the
  // still-default 1024 regardless of a pagesize override applied afterward,
  // reporting a page count that didn't match the chunking actually used below.
  const size_t MAX_PAGE_SIZE_BYTES = 4096;
  size_t PAGE_SIZE_BYTES = 1024;
  if (server.hasArg("pagesize"))
  {
    long requestedPageSize = server.arg("pagesize").toInt();
    if (requestedPageSize > 0 && (size_t)requestedPageSize <= MAX_PAGE_SIZE_BYTES)
      PAGE_SIZE_BYTES = requestedPageSize;
  }

  int step = server.arg("step").toInt();
  File file = SPIFFS.open(server.arg("file"), "r");
  // Without this check, an invalid/missing file (bad "file" arg) doesn't fail
  // here -- file.size()/seek()/readBytes() all silently no-op/return 0 on an
  // unopened File (see File::read()/seek()/size() null-checking _p in FS.cpp),
  // so every page read below comes up 0 bytes and the short-read padding loop
  // fills the entire page with 0xff. That page still gets checksummed and
  // transmitted to the inverter's bootloader as if it were real firmware data,
  // instead of this request failing with a clear error.
  if(!file) {server.send(500, "text/plain", "File Open Failed"); return;}
  int pages = (file.size() + PAGE_SIZE_BYTES - 1) / PAGE_SIZE_BYTES;
  String message;

  if (step == -1)
  {
    int c;
    sendCommand("reset");

    if (fastUart)
    {
      Serial.begin(115200);
      fastUart = false;
      fastUartAvailable = true; //retry after reboot
    }
    do {
      c = Serial.read();
    } while (c != 'S' && c != '2');

    if (c == '2') //version 2 bootloader
    {
      Serial.write(0xAA); //Send magic
      while (Serial.read() != 'S');
    }
    
    Serial.write(pages);
    while (Serial.read() != 'P');
    message = "reset";
  }
  else
  {
    bool repeat = true;
    file.seek(step * PAGE_SIZE_BYTES);
    char buffer[MAX_PAGE_SIZE_BYTES];
    size_t bytesRead = file.readBytes(buffer, PAGE_SIZE_BYTES);

    while (bytesRead < PAGE_SIZE_BYTES)
      buffer[bytesRead++] = 0xff;

    uint32_t crc = crc32((uint32_t*)buffer, PAGE_SIZE_BYTES / 4, 0xffffffff);

    while (repeat)
    {
      Serial.write(buffer, PAGE_SIZE_BYTES);
      while (!Serial.available());
      char res = Serial.read();

      if ('C' == res) {
        Serial.write((char*)&crc, sizeof(uint32_t));
        while (!Serial.available());
        res = Serial.read();
      }

      switch (res) {
        case 'D':
          message = "Update Done";
          repeat = false;
          fastUartAvailable = true;
          break;
        case 'E':
          while (Serial.read() != 'T');
          break;
        case 'P':
          message = "Page write success";
          repeat = false;
          break;
        default:
        case 'T':
          break;
      }
    }
  }
  server.send(200, "text/json", "{ \"message\": \"" + message + "\", \"pages\": " + pages + " }");
  file.close();
}

static void handleWifi()
{
  bool apChanged = server.hasArg("apSSID") && server.hasArg("apPW");
  bool staChanged = server.hasArg("staSSID") && server.hasArg("staPW");
  String apSSID = server.arg("apSSID");
  String apPW = server.arg("apPW");
  String staSSID = server.arg("staSSID");
  String staPW = server.arg("staPW");

  if(!apChanged && !staChanged)
  {
    String json = "{\"apSSID\":\"" + WiFi.softAPSSID() + "\",\"staSSID\":\"" + WiFi.SSID() +
      "\",\"staIP\":\"" + WiFi.localIP().toString() + "\"}";
    server.send(200, "application/json", json);
    return;
  }

  // Acknowledge before applying anything -- for an AP change this response may
  // or may not reach the client before the radio restarts below (deferred a
  // couple of seconds to give it a chance), but the client-side UI no longer
  // depends on it: it already warned before submitting and shows its own
  // "restarting, reconnect if needed" notice regardless of whether this
  // request completes.
  server.send(200, "text/plain", "ok");

  if (apChanged)
  {
    pendingApSSID = apSSID;
    pendingApPW = apPW;
    pendingApChange = true;
    pendingApChangeAtMillis = millis() + AP_CHANGE_DELAY_MS;
  }
  else if (staChanged)
  {
    WiFi.mode(WIFI_AP_STA);
    WiFi.begin(staSSID.c_str(), staPW.c_str());
  }
}

static void handleBaud()
{
  if (fastUart)
    server.send(200, "text/html", "fastUart on");
  else
    server.send(200, "text/html", "fastUart off");
}

void staCheck(){
  sta_tick.detach();
  if(!(uint32_t)WiFi.localIP()){
    WiFi.mode(WIFI_AP); //disable station mode
  }
}

void setup(void){
  // Default hardware RX buffer is only 128 bytes -- at the 921600 baud "fastuart"
  // rate, that's ~1.4ms of headroom before an overflow silently drops bytes. That
  // used to be enough because handleCommand() read Serial continuously with
  // nothing else in between; now it periodically calls server.sendContent() (a
  // network operation -- WiFi ACK/TCP backpressure delays are easily a few ms)
  // interleaved with those reads, and any such call that runs longer than the
  // hardware FIFO can cover means dropped bytes -- showing up as JSON that looks
  // syntactically fine but is randomly missing values, not a parse failure.
  // Must be called before Serial.begin() to take effect.
  Serial.setRxBufferSize(2048);
  Serial.begin(115200);
  Serial.setTimeout(100);
  SPIFFS.begin();

  //WIFI INIT
  #ifdef WIFI_IS_OFF_AT_BOOT
    enableWiFiAtBootTime();
  #endif
  WiFi.mode(WIFI_AP_STA);
  WiFi.begin();
  sta_tick.attach(10, staCheck);

  MDNS.begin(host);

  updater.setup(&server);
  
  //SERVER INIT
  ArduinoOTA.setHostname(host);
  ArduinoOTA.begin();
  // ESP8266WebServer discards incoming request headers by default -- this is
  // what lets handleFileRead()/handleAssetLoader() actually see a client's
  // If-None-Match via server.header(), for the ETag/304 conditional-GET path
  // on index.html and assetloader.js (the two files that can't be reached
  // through assetloader.js's own "?v=" cache-busted URLs).
  server.collectHeaders("If-None-Match");
  //list directory
  server.on("/list", HTTP_GET, handleFileList);
  //cache-version-resolving script index.html's data-src/data-href elements load
  server.on("/assetloader.js", HTTP_GET, handleAssetLoader);
  // No GET handler for /edit -- this used to try to serve /edit.htm, a
  // standalone file-browser/editor page (inherited from the ESP8266 core's
  // FSBrowser example, which this project's /edit API is adapted from) that
  // was never actually included in data/. Always 404'd; removed rather than
  // kept as a no-op, since PUT/DELETE/POST /edit below are the real,
  // currently-used file-management API and don't need a GET counterpart --
  // reading a file's content is already served by the plain GET /<filename>
  // path (see handleFileRead()), not through /edit at all.
  //create file
  server.on("/edit", HTTP_PUT, handleFileCreate);
  //delete file
  server.on("/edit", HTTP_DELETE, handleFileDelete);
  //first callback is called after the request has ended with all parsed arguments
  //second callback handles file uploads at that location
  server.on("/edit", HTTP_POST, [](){ server.send(200, "text/plain", ""); }, handleFileUpload);

  server.on("/wifi", handleWifi);
  server.on("/cmd", handleCommand);
  server.on("/fwupdate", handleUpdate);
  server.on("/baud", handleBaud);
  server.on("/swd/begin", []() {
    // See if we can communicate. If so, return information about the target.
    // This shouldn't reset the target, but it does need to communicate,
    // and the debug port itself will be reset.
    //
    // If all is well, this returns some identifying info about the target.

    uint32_t idcode;

    if (swd.begin() && swd.getIDCODE(idcode)) {

      char output[128];
      snprintf(output, sizeof output, "{\"connected\": true, \"idcode\": \"0x%02x\" }", idcode);
      server.send(200, "application/json", String(output));

    } else {
      server.send(200, "application/json", "{\"connected\": false}");
    }
  });
  server.on("/swd/uid", []() {
    // STM32F103 Reference Manual, Chapter 30.2 Unique device ID register (96 bits)
    // http://www.st.com/st-web-ui/static/active/en/resource/technical/document/reference_manual/CD00171190.pdf

    uint32_t REG_U_ID = 0x1FFFF7E8; //96 bits long, read using 3 read operations

    uint16_t off0;
    uint16_t off2;
    uint32_t off4;
    uint32_t off8;

    swd.memLoadHalf(REG_U_ID + 0x0, off0);
    swd.memLoadHalf(REG_U_ID + 0x2, off2);
    swd.memLoad(REG_U_ID + 0x4, off4);
    swd.memLoad(REG_U_ID + 0x8, off8);

    char output[128];
    snprintf(output, sizeof output, "{\"uid\": \"0x%04x-0x%04x-0x%08x-0x%08x\" }", off0, off2, off4, off8);
    server.send(200, "application/json", String(output));
  });
  server.on("/swd/halt", []() {
    if (swd.begin()) {
      char output[128];
      snprintf(output, sizeof output, "{\"halt\": \"%s\"}", swd.debugHalt() ? "true" : "false");
      server.send(200, "application/json", String(output));
    } else {
      server.send(200, "text/plain", "SWD Error");
    }
  });
  server.on("/swd/run", []() {
    if (swd.begin()) {
      char output[128];
      snprintf(output, sizeof output, "{\"run\": \"%s\"}", swd.debugRun() ? "true" : "false");
      server.send(200, "application/json", String(output));
    } else {
      server.send(200, "text/plain", "SWD Error");
    }
  });
  server.on("/swd/reset", []() {
    if (swd.begin()) {
      bool debugHalt = swd.debugHalt();
      bool debugReset = false;
      if (server.hasArg("hard")) {
        swd.reset();
        debugReset = true;
      } else {
        debugReset = swd.debugReset();
      }
      char output[128];
      snprintf(output, sizeof output, "{\"halt\": \"%s\", \"reset\": \"%s\"}", debugHalt ? "true" : "false", debugReset ? "true" : "false");
      server.send(200, "application/json", String(output));
    } else {
      server.send(200, "text/plain", "SWD Error");
    }
  });
  server.on("/swd/zero", []() {

    // See handleFileRead() for why this can't live in setup() instead.
    server.client().setNoDelay(1);

    char output[128];

    if (swd.begin()) {

      uint32_t addrTotal = addrEnd - addr;
      server.setContentLength(CONTENT_LENGTH_UNKNOWN);
      server.send(200, "text/plain", "");

      swd.debugHalt();
      swd.debugHaltOnReset(1);
      swd.reset();
      swd.unlockFlash();

      //METHOD #1
      swd.flashEraseAll();

      //METHOD #2
      // Before programming internal SRAM, the ARM Cortex-M3 should first be reset and halted.
      /*
        1. Write 0xA05F0003 to DHCSR. This will halt the core.
        2. Write 1 to bit VC_CORERESET in DEMCR. This will enable halt-on-reset
        3. Write 0xFA050004 to AIRCR. This will reset the core.
      */
      //swd.flashloaderSRAM();

      uint32_t addrNext = addr;
      uint32_t addrIndex = 0;
      uint32_t addrBuffer = 0x00000000; //Used by METHOD #2
      do {
        //Serial.printf("------ %08x -> %08x ------\n", addrNext, addrBuffer);

        snprintf(output, sizeof output, "%08x:", addrNext);
        server.sendContent(output);

        uint32_t eraseBuffer[4];
        memset(eraseBuffer, 0xff, sizeof(eraseBuffer));

        for (int i = 0; i < 4; i++)
        {
          //METHOD #2
          //swd.writeBufferSRAM(addrBuffer, eraseBuffer, 1);

          //METHOD #3
          //swd.flashWrite(addrNext, eraseBuffer[i]);

          snprintf(output, sizeof output, " | %02x %02x %02x %02x", (uint8_t)(eraseBuffer[i] >> 0), (uint8_t)(eraseBuffer[i] >> 8), (uint8_t)(eraseBuffer[i] >> 16), (uint8_t)(eraseBuffer[i] >> 24));
          server.sendContent(output);

          addrNext += 4;
          addrBuffer += 4;
        }

        server.sendContent("\n");

        addrIndex++;
      } while (addrNext <= addrEnd);

      //METHOD #2
      //swd.flashloaderRUN(addr, addrBuffer);

      swd.debugHaltOnReset(0);
      swd.debugReset();

      server.sendContent(""); //end stream

    } else {
      server.send(200, "text/plain", "SWD Error");
    }
  });
  server.on("/swd/hex", []() {

    // See handleFileRead() for why this can't live in setup() instead.
    server.client().setNoDelay(1);

    if (swd.begin()) {

      if (server.hasArg("bootloader")) {
        addr = 0x08000000;
        addrEnd = 0x08000fff;
      } else if (server.hasArg("flash")) {
        addr = 0x08001000;
        addrEnd = 0x0801ffff;
        //addrEnd = 0x080011ff; //Quick Debug
      } else if (server.hasArg("ram")) {
        addr = 0x20000000;
        addrEnd = 0x200003ff; //Note: Read is limited to 0x200003ff but you can write to higher portion of RAM
      }
      server.setContentLength(CONTENT_LENGTH_UNKNOWN);
      server.send(200, "text/plain", "");

      uint32_t addrCount = 256;
      uint32_t addrNext = addr;
      // Declared once and reused (via clear()) rather than fresh per iteration --
      // a full flash dump runs this ~120 times, and String::clear() only resets
      // the length, not the underlying buffer/capacity, so this settles into one
      // allocation instead of ~120 malloc/free cycles of a multi-KB buffer.
      //
      // Also passes `data` straight to sendContent() (StreamString is-a String)
      // instead of the original data.readString() -- Stream::readString() reads
      // one byte at a time and, since StreamString's default peekPointer treats
      // reads as consuming, each byte read also does string->remove(0, 1), an
      // O(n) front-erase. That made the old per-iteration copy O(n^2) in the
      // buffer size for no reason, on top of allocating yet another String.
      StreamString data;
      do {

        //Serial.printf("------ %08x ------\n", addrNext);

        data.clear();
        swd.hexDump(addrNext, addrCount, data);
        // StreamString inherits both String and Stream, so plain sendContent(data)
        // is an ambiguous overload -- disambiguate to the String& one explicitly.
        server.sendContent(static_cast<String&>(data));

        addrNext += (addrCount * 4); //step = count * 4 bytes in int32 word
      } while (addrNext <= addrEnd);

      server.sendContent(""); //end stream

    } else {
      server.send(200, "text/plain", "SWD Error");
    }
  });
  server.on("/swd/bin", []() {

    // See handleFileRead() for why this can't live in setup() instead.
    server.client().setNoDelay(1);

    if (swd.begin()) {

      String filename = "flash.bin";

      if (server.hasArg("bootloader")) {
        addr = 0x08000000;
        addrEnd = 0x08000fff;
        filename = "bootloader.bin";
      } else if (server.hasArg("flash")) {
        addr = 0x08001000;
        addrEnd = 0x0801ffff;
      }
      
      server.sendHeader("Content-Disposition", "attachment; filename = \"" + filename + "\"");
      server.setContentLength(addrEnd - addr + 1); //CONTENT_LENGTH_UNKNOWN
      server.send(200, "application/octet-stream", "");

      // Was server.sendContent(String(byte)) -- for a uint8_t, String(unsigned char)
      // renders its decimal text ("65"), not the raw byte 0x41, so every downloaded
      // .bin was corrupted text instead of binary. Batching into a buffer and using
      // client().write() (length-aware, so an embedded 0x00 byte -- entirely normal
      // in firmware binaries -- doesn't get mistaken for a string terminator) also
      // avoids sending one TCP packet per single byte across the whole flash region.
      const size_t sendBufSize = 512;
      uint8_t sendBuf[sendBufSize];
      size_t sendBufLen = 0;

      uint32_t addrNext = addr;
      do {

        //Serial.printf("------ %08x ------\n", addrNext);

        uint8_t byte;
        swd.memLoadByte(addrNext, byte);
        sendBuf[sendBufLen++] = byte;

        if (sendBufLen == sendBufSize)
        {
          server.client().write(sendBuf, sendBufLen);
          sendBufLen = 0;
        }

        addrNext++;
      } while (addrNext <= addrEnd);

      if (sendBufLen > 0)
        server.client().write(sendBuf, sendBufLen);

      server.sendContent(""); //end stream

    } else {
      server.send(200, "text/plain", "SWD Error");
    }
  });
  server.on("/swd/mem/flash", []() {

    // See handleFileRead() for why this can't live in setup() instead.
    server.client().setNoDelay(1);

    char output[128];

    if (swd.begin()) {

      if (server.hasArg("file")) {

        if (server.hasArg("bootloader")) {
          addr = 0x08000000;
          addrEnd = 0x08000fff;
        } else if (server.hasArg("flash")) {
          addr = 0x08001000;
          addrEnd = 0x0801ffff;
        }

        String filename = server.arg("file");
        File fs = SPIFFS.open("/" + filename, "r");
        if (fs)
        {
          server.setContentLength(CONTENT_LENGTH_UNKNOWN);
          server.send(200, "text/plain", "");

          swd.debugHalt();
          swd.debugHaltOnReset(1); //reset lock into halt
          swd.reset();
          swd.unlockFlash();

          pinMode(LED_BUILTIN, OUTPUT);

          uint32_t addrNext = addr;
          uint32_t addrIndex = addr;
          uint32_t addrBuffer = 0x00000000;

          while (addrNext < addrEnd && fs.available())
          {
            swd.debugHalt();
            if (addrBuffer == 0x00000000)
            {
              swd.flashloaderSRAM(); //load flashloader to SRAM @ 0x20000000
            }

            digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN));
            
            uint8_t PAGE_SIZE = 6; //webserver max chunks
            for (uint8_t p = 0; p < PAGE_SIZE; p++)
            {
              //Serial.printf("------ %08x ------\n", addrIndex);
              if (fs.available() == 0)
                break;

              snprintf(output, sizeof output, "%08x:", addrIndex);
              server.sendContent(output);

              for (int i = 0; i < 4; i++)
              {
                if (fs.available() == 0)
                  break;

                char sramBuffer[4];
                fs.readBytes(sramBuffer, 4);
                swd.writeBufferSRAM(addrBuffer, (uint8_t*)sramBuffer, sizeof(sramBuffer)); //append to SRAM after flashloader

                snprintf(output, sizeof output, " | %02x %02x %02x %02x", sramBuffer[0], sramBuffer[1], sramBuffer[2], sramBuffer[3]);
                server.sendContent(output);

                addrIndex += 4;
                addrBuffer += 4;
              }
              server.sendContent("\n");
            }
            swd.flashloaderRUN(addrNext, addrBuffer);
            delay(400); //Must wait for flashloader to finish
 
            addrBuffer = 0x00000000;
            addrNext = addrIndex;
          }

          swd.debugHaltOnReset(0); //no reset halt lock
          swd.reset(); //hard-reset

          fs.close();
          SPIFFS.remove("/" + filename);

          server.sendContent(""); //end stream
          digitalWrite(LED_BUILTIN, HIGH); //OFF
        } else {
          server.send(200, "text/plain", "File Error");
        }
      } else {
        server.send(200, "text/plain", ".bin File Required");
      }
    } else {
      server.send(200, "text/plain", "SWD Error");
    }
  });
  //called when the url is not defined here
  //use it to load content from SPIFFS
  server.onNotFound([](){
    if(!handleFileRead(server.uri()))
    {
      server.sendHeader("Refresh", "6; url=/update");
      server.send(404, "text/plain", "FileNotFound");
    }
  });

  server.begin();

  MDNS.addService("http", "tcp", 80);
}
 
void loop(void){
  server.handleClient();
  ArduinoOTA.handle();
  // note: ArduinoOTA.handle() calls MDNS.update();

  if (pendingApChange && (long)(millis() - pendingApChangeAtMillis) >= 0)
  {
    pendingApChange = false;
    WiFi.softAP(pendingApSSID.c_str(), pendingApPW.c_str());
  }
}
