'use client';

import Script from 'next/script';
import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';

// Chatwoot live-chat / AI chat bot widget (Heidi 2026-12-07).
// Installed on every customer-facing page: next/script with
// `afterInteractive` appends the loader to <body> once the page is
// interactive, i.e. just before </body> in load order, which is where
// Chatwoot's install snippet asks to sit. The SDK then injects its own
// bubble + iframe. Loads on every hostname (test site included) so the
// bot can be tried before release.
//
// NOT on the admin 後台 (Heidi 2026-12-07): /admin and everything under
// it never shows the bubble. The SDK is not loaded when the first page
// is an admin page; when staff move between public and admin pages
// without a full reload, the bubble is hidden / shown in place because
// the SDK, once loaded, stays on the page.
export const CHATWOOT_BASE_URL = 'https://staging.wander-cs.com';
export const CHATWOOT_WEBSITE_TOKEN = 'XiniKkBv2odqxWDEHMZdq2aW';

type ChatwootApi = {
  toggle: (state?: 'open' | 'close') => void;
  toggleBubbleVisibility: (state: 'show' | 'hide') => void;
};

function chatwootApi(): ChatwootApi | undefined {
  return (window as unknown as { $chatwoot?: ChatwootApi }).$chatwoot;
}

/** `/admin`, `/zh/admin/bookings`, `/en/admin` … — any admin 後台 page. */
export function isAdminPath(pathname: string): boolean {
  return /^(\/(zh|en))?\/admin(\/|$)/.test(pathname);
}

export default function ChatwootWidget() {
  const pathname = usePathname() || '';
  const hidden = isAdminPath(pathname);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;

  useEffect(() => {
    const apply = () => {
      const cw = chatwootApi();
      if (!cw) return;
      if (hiddenRef.current) {
        cw.toggle('close');
        cw.toggleBubbleVisibility('hide');
      } else {
        cw.toggleBubbleVisibility('show');
      }
    };
    apply();
    // The SDK may finish loading after a client-side navigation landed on
    // an admin page; re-apply the current state once it is ready.
    window.addEventListener('chatwoot:ready', apply);
    return () => window.removeEventListener('chatwoot:ready', apply);
  }, [hidden]);

  if (hidden) return null;

  return (
    <Script id="chatwoot-sdk" strategy="afterInteractive">{`
      (function(d,t) {
        if (window.chatwootSDK) return;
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
