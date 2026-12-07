import Script from 'next/script';

// Chatwoot live-chat / AI chat bot widget (Heidi 2026-12-07).
// Installed on every page: next/script with `afterInteractive` appends the
// loader to <body> once the page is interactive, i.e. just before </body>
// in load order, which is where Chatwoot's install snippet asks to sit.
// The SDK then injects its own bubble + iframe. Loads on every hostname
// (test site included) so the bot can be tried before release.
export const CHATWOOT_BASE_URL = 'https://staging.wander-cs.com';
export const CHATWOOT_WEBSITE_TOKEN = 'XiniKkBv2odqxWDEHMZdq2aW';

export default function ChatwootWidget() {
  return (
    <Script id="chatwoot-sdk" strategy="afterInteractive">{`
      (function(d,t) {
        var BASE_URL="${CHATWOOT_BASE_URL}";
        var g=d.createElement(t),s=d.getElementsByTagName(t)[0];
        g.src=BASE_URL+"/packs/js/sdk.js";
        g.async = true;
        s.parentNode.insertBefore(g,s);
        g.onload=function(){
          window.chatwootSDK.run({
            websiteToken: '${CHATWOOT_WEBSITE_TOKEN}',
            baseUrl: BASE_URL
          })
        }
      })(document,"script");
    `}</Script>
  );
}
