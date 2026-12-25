# Provenance

The helper in this folder (Sources, Tests, build.sh, device-helper.sb and
PROTOCOL.md) is adapted from the device helper of Synara
(https://github.com/Emanuele-web04/synara, `apps/server/native/device-helper`,
commit 240c05506a672fc4a31b064e8679309fce7669eb), MIT licensed - its licence
is `LICENSE` beside this file and is listed in the app's open-source notices.
Changes: names and identifiers renamed, dashes in comments, the cache note in
PROTOCOL.md.

Parts of `HIDBridge` and the DTUHID wire format were in turn learned or ported
from facebook/idb (https://github.com/facebook/idb), MIT licensed:

    Copyright (c) Meta Platforms, Inc. and affiliates.

    Permission is hereby granted, free of charge, to any person obtaining a
    copy of this software and associated documentation files (the
    "Software"), to deal in the Software without restriction, including
    without limitation the rights to use, copy, modify, merge, publish,
    distribute, sublicense, and/or sell copies of the Software, and to permit
    persons to whom the Software is furnished to do so, subject to the
    following conditions:

    The above copyright notice and this permission notice shall be included
    in all copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS
    OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
    MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN
    NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
    DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
    OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE
    USE OR OTHER DEALINGS IN THE SOFTWARE.
