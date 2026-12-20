# Headful Google Chrome on a virtual display.
#
# Not headless: a real browser drawing to a real (if virtual) X server, so it
# has real fonts, screen metrics and window behaviour. `--headless=new` reports
# HeadlessChrome in the UA and an 800x600 screen.
#
# Google Chrome rather than Debian's chromium: its UA client hints carry the
# "Google Chrome" brand real desktops report, and it tracks current stable.
FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb x11-utils x11vnc \
      dbus dbus-x11 \
      # Without fonts a headful browser still renders, but the font list is
      # empty — itself a strong automation signal, and pages look wrong.
      fonts-liberation fonts-noto fonts-noto-color-emoji fonts-dejavu-core \
      procps curl ca-certificates \
 # Google's apt repo serves amd64 and arm64. A .asc key needs no gnupg.
 && install -d /etc/apt/keyrings \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
      -o /etc/apt/keyrings/google-chrome.asc \
 && echo "deb [signed-by=/etc/apt/keyrings/google-chrome.asc] https://dl.google.com/linux/chrome/deb/ stable main" \
      > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends \
      google-chrome-stable \
 && rm -rf /var/lib/apt/lists/*

# Force-installs uBlock Origin Lite. Ads and trackers were about half the CPU
# and RAM of a news page.
COPY docker/chrome/policies.json /etc/opt/chrome/policies/managed/policies.json

COPY docker/chrome/start.sh /usr/local/bin/start-chrome.sh
RUN chmod +x /usr/local/bin/start-chrome.sh

# Persisted by a volume so cookies and site data survive a restart.
RUN mkdir -p /profile
VOLUME ["/profile"]

EXPOSE 9222 5900
ENTRYPOINT ["/usr/local/bin/start-chrome.sh"]
