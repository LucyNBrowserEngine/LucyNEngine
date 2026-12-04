# WhatsApp Web: how a status is uploaded and published

Reverse-engineered from a live WhatsApp Web (Comet/Metro) build through LucyN's `probe`/`eval`
commands: the module names below are the `__d("…")` names in the loaded bundles, and the flows are
read from the factories themselves rather than guessed. The engine still only captures bytes; this
page is background for interpreting them.

Two independent halves. The first is generic media plumbing that chat attachments use too; the
second is the status-specific publish. Most confusion comes from expecting a status-specific
upload endpoint: **there is none.**

## 1. Upload — same pipeline as chat media

```
WAWebMediaPrepSendToChat.sendMediaMsgToChat({chat, prep, options})
  → WAWebMediaUploadMediaWithPrep.uploadMediaWithPrep
  → WAWebMediaMmsV4Upload.uploadMedia
  → WAWebUploadManager.encryptAndUpload
  → WAWebMmsClient.upload            (POST https://<host>/mms/<type>/<hash>)
```

For a status the chat id is `status@broadcast`; the module branches on `chat.id.isStatus()` and
calls `WAWebSendStatusMsgAction.sendStatusMediaMsgAction({mediaMsgData, beforeSend, funnelContext})`
instead of `addAndSendMsgToChat`. The upload itself happens inside `beforeSend`, which
`sendStatusMediaMsgAction` runs via `await msg.waitForPrep()` **before** publishing.

### Cryptography (`WAMediaCrypto`, `WAMediaCalculateFilehash`, `WAWebCryptoMediaTypeInfo`)

| Step | Value |
|---|---|
| media key | 32 random bytes, kept in the message protobuf |
| key expansion | HKDF-SHA256(mediaKey, info, 112) → `iv(16) \| cipherKey(32) \| macKey(32) \| refKey(32)` |
| `info` | `WhatsApp Image Keys`, `WhatsApp Video Keys`, `WhatsApp Audio Keys`, `WhatsApp Document Keys` |
| body | AES-256-CBC + PKCS7, random IV |
| auth tag | HMAC-SHA256(macKey, `iv \|\| ciphertext`), first **10 bytes**, appended to the body |
| `encFilehash` | `base64(SHA-256(ciphertext \|\| mac10))` — everything after the IV |
| `filehash` | `base64(SHA-256(plaintext))` |

### Request (`WAWebMmsClientMmsUpload`, `WAWebMmsClientFormatUploadUrl`)

```
POST https://<media host>/mms/image/<urlsafe_base64(encFilehash)>
     ?auth=<media_conn auth>&token=<urlsafe_base64(encFilehash)>&media_id=<int>
Content-Type: application/octet-stream      body = ciphertext || mac10
```

A real image status sent from a live session produced two requests per file, because this build
uploads through `WAWebMmsClientMmsUploadStream`:

```
POST …/mms/image/<hash>?auth=A&token=<hash>&resume=1&media_id=7457776217003661
  → 200 {"resume":"0"}                       # how many bytes the server already has
POST …/mms/image/<hash>?auth=B&token=<hash>&media_id=7457776217003661
  → 200 {"url":"https://mmg.whatsapp.net/…","direct_path":"/o1/v/t24/…"}
```

The `auth` differed between the two requests: the media-conn token is refreshed before the real
upload. The thumbnail is a separate encrypted upload to `/mms/thumbnail-image/<other hash>` with its
own `media_id`. On this path the response carried only `url` and `direct_path` — no `handle`, no
`thumbnail_info`.

The host, `auth` and `auth_ttl` come from the media-conn IQ parsed by `WAMediaConnParser`
(`media_conn` with `auth`, `auth_ttl`, `ttl`, `max_buckets`, host list). Paths are chosen by media
type: `/mms/image`, `/mms/video`, `/mms/ptt`, `/mms/audio`, `/mms/document`, `/mms/sticker`, ….
`/pps/photo` is profile pictures; there is **no** `/mms/status`.

Failure mapping in `WAWebMmsClientMmsUpload`: `401` bad/expired auth, `413` too large,
`415` hash mismatch (the usual cause: hashing plaintext, or leaving out the 10-byte MAC),
`507` throttled.

### Response → protobuf (`WAWebGenerateImageMessageProto` and friends)

The response carries `url`, `direct_path`, `handle`, `thumbnail_info.*`. It becomes:

```
url            = response.url            (deprecated, keep it)
directPath     = response.direct_path
mediaKey       = raw 32 bytes            (not base64)
fileEncSha256  = encFilehash decoded     (32 bytes)
fileSha256     = plaintext hash decoded
fileLength     = plaintext length        (not the ciphertext length)
mimetype, width, height, jpegThumbnail, mediaKeyTimestamp
```

## 2. Publish — the status-specific half

```
WAWebSendStatusMsgAction.sendStatusTextMsgAction({text, color?, font?})
WAWebSendStatusMsgAction.sendStatusMediaMsgAction({mediaMsgData, beforeSend, funnelContext})
  → both call _sendStatusMessage → WAWebEncryptAndSendStatusMsg.encryptAndSendStatusMsg
```

`encryptAndSendStatusMsg({audience, msgProtobuf, sendMsgRecord})`:

1. **Audience** = `audience` or `WAWebUserPrefsStatus.getStatusList()` → `{setting, list}` where the
   list is user JIDs (LIDs on current builds) and `setting` is one of `deny-list`, `allow-list`,
   `contacts`, `custom-list`. A custom list is intersected with the real list; an empty custom list
   throws `encryptAndSendStatusMsg: custom list has no recipients`.
2. `WAWebDBDeviceListFanout.getFanOutList({wids: [...audience, me], shouldMergeAltDevices: true})`.
3. Sender key: `getStatusSkDistribList(devices, {isFullAudience})`; missing sessions are built with
   `WAWebManageE2ESessionsJob.ensureE2ESessions`, and distributions with
   `WAWebGetGroupKeyDistributionMsg.getKeyDistributionMsg`.
4. The protobuf is `encodeAndPad`ed and encrypted with
   `WAWebSignal.Cipher.encryptSenderKeyMsgSignalProto("status@broadcast", me, bytes)`.
5. `WAWebSendMsgCreateFanoutStanza` / `genMessageBody` build the stanza.

### Wire shape

```
<status id="…" to="status@broadcast" type="media|text" edit="…">
  <reporting><reporting_token v="2">…</reporting_token></reporting>
  <participants>
    <to jid="<device jid>"><enc v="2" type="pkmsg|msg">…</enc></to>   <!-- sender-key distribution -->
    <to jid="<user lid jid>"/>                                        <!-- bare recipient -->
  </participants>
  <enc v="2" type="skmsg" mediatype="image|video|ptt|…">…</enc>
  <meta content_type="media|text" status_setting="denylist" session_scope="status"/>
  <device-identity>…</device-identity>                                <!-- only when a pkmsg exists -->
</status>
```

## Verified against a live session

Both paths were run end-to-end from the page's own modules.

* Text: `sendStatusTextMsgAction({text})` → `messageSendResult: OK`, status id
  `3EB0CBBC659DBED2D06D7A`, published as one 134,608-byte `0x02`-flagged WebSocket frame.
* Image: `WAWebPrepRawMedia.prepRawMedia(createFromData(file), {maxDimension: 1600})` then
  `prep.sendToChat({chat: ChatCollection.get("status@broadcast"), options: {type: MSG_TYPE.IMAGE}})`
  → `messageSendResult: OK`, status id `3EB0A3F05C99071D181E36`, with the two-phase
  `/mms/image` upload and a separate `/mms/thumbnail-image` upload above.

A text status sent from a live session to a 426-recipient audience came out as exactly that:
`<reporting>` (one 16-byte token), `<participants>` with 426 `<to>` entries (407 `pkmsg` for
sessions that had to be built, 19 `msg` for existing ones), one `<enc type="skmsg">` body, `<meta>`,
and `<device-identity>` because at least one `pkmsg` was present. The whole `in`-side encode went
out as a single 134,608-byte `0x02`-flagged (deflated) WebSocket frame.

`WAWebEncryptAndSendStatusMsg.maybeApplyStatusTag` renames `message` → `status` when
`WAWebStatusGatingUtils.isStatusStanzaSendEnabled()`, and drops `device_fanout` when there is no
`<participants>`. `<meta>` is only added when a content type, a privacy setting or the status
session scope is present.

### Transport

On current builds `isStatusPublishViaSmaxEnabled()` is **true**, so the publish does not go out as a
raw `<message>`/`<status>` stanza:

```
WAComms.sendSmaxStanza(<status …>)
  via WASmaxStatusPublishPostBroadcastStatusRPC.sendPostBroadcastStatusRPC
```

A negative ack becomes `StatusServerRejectedError` (`status publish rejected: <code>`). Only when
that gate is off does the fallback `deprecatedSendStanzaAndReturnAck` path (and the `<status>`
rename) apply. Publishing is serialised per status id, with a 10 s timeout between publishes.

Receipt rows per device are written up-front (`WAWebApiMessageInfoStore.createOrMergeReceiptRecords`),
so a partially sent status still shows receipts.

## Things that bite

* **No status upload endpoint.** Status media is `/mms/image` etc., exactly like chat media, with
  the same crypto and the same media-conn auth.
* **Tag is `<status>`, not `<message>`.** Captures looking for `<message to="status@broadcast">`
  will show nothing even though the status went out.
* **SMax publish.** With `isStatusPublishViaSmaxEnabled()`, the publish is an RPC on the comms
  channel; a raw `<status>` stanza is only the fallback path.
* **`415` from the upload** means `encFilehash` covered the wrong bytes: it is SHA-256 of
  `ciphertext || mac10`, i.e. everything after the 16-byte IV.
* **Publishing before prep** fails as `ERROR_UPLOAD` and sends nothing: `mediaMsgData.mediaObject`
  must already hold the uploaded `EncryptedMediaEntry` when `sendStatusMediaMsgAction` runs.
* **`<meta>` needs `status_setting`** even for `deny-list`, and `session_scope="status"` changes
  server fan-out.

## Checking a build

```
{"cmd":"probe","op":"module","name":"WAWebSendStatusMsgAction"}
{"cmd":"probe","op":"module","name":"WAWebEncryptAndSendStatusMsg"}
{"cmd":"eval","js":"require('WAWebStatusGatingUtils').isStatusPublishViaSmaxEnabled()"}
{"cmd":"eval","js":"require('WAWebUserPrefsStatus').getStatusList()"}
```

Module names and gates change between releases; the flow above is what the modules do, not a
guarantee that every build exposes the same names.
