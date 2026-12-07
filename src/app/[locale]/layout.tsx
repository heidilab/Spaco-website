import Script from 'next/script';
import { NextIntlClientProvider } from 'next-intl';
import { getMessages } from 'next-intl/server';
import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { routing } from '@/i18n/routing';
import Header from '@/components/layout/Header';
import Footer from '@/components/layout/Footer';
import { AuthProvider } from '@/contexts/AuthContext';
import VisitTracker from '@/components/VisitTracker';
import SettlementDebtNotice from '@/components/account/SettlementDebtNotice';
import JsonLd from '@/components/seo/JsonLd';
import { buildOrganizationLd, type OrganizationBranch } from '@/lib/jsonLd';
import { groupBranches } from '@/lib/branchGrouping';
import { buildMetadata } from '@/lib/seo';
import ChatwootWidget from '@/components/ChatwootWidget';

export function generateStaticParams() {
  return routing.locales.map((locale) => ({ locale }));
}

// Site-wide metadata defaults; per-page layouts override individual fields
// via their own generateMetadata.
export async function generateMetadata({
  params,
}: { params: { locale: string } }): Promise<Metadata> {
  return buildMetadata({
    pageId: '__none',
    locale: params.locale as 'zh' | 'en',
    path: '/',
  });
}

export default async function LocaleLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: { locale: string };
}) {
  const { locale } = params;
  if (!(routing.locales as readonly string[]).includes(locale)) {
    notFound();
  }

  const messages = await getMessages();

  // Branches for the Organization schema — 分店管理 first, the fixed list
  // if the registry cannot be read.
  let orgBranches: OrganizationBranch[] | undefined;
  try {
    const { loadActiveVenuesServer } = await import('@/lib/venueRegistryServer');
    orgBranches = groupBranches(await loadActiveVenuesServer()).map((b) => ({
      name: b.name,
      streetAddress: { zh: b.rooms[0].address?.zh || '', en: b.rooms[0].address?.en || b.rooms[0].address?.zh || '' },
    }));
  } catch { /* fallback inside buildOrganizationLd */ }

  // Google Ads / Analytics gtag — only emitted when the env var is set.
  // We use NEXT_PUBLIC_GOOGLE_ADS_ID (e.g. "AW-1234567890" or "G-XXXX")
  // so conversion-tracking on the WhatsApp CTA works without redeploys.
  const gtagId = process.env.NEXT_PUBLIC_GOOGLE_ADS_ID;
  const GTM_ID = 'GTM-MLZ5CBQ6';
  const META_PIXEL_ID = '860434703823378';
  const isProductionDeploy = process.env.VERCEL_ENV === 'production';

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        {/* Google Tag Manager — loaded as early as possible. */}
        <Script id="gtm-loader" strategy="afterInteractive">{`
          (function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
          new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
          j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
          'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
          })(window,document,'script','dataLayer','${GTM_ID}');
        `}</Script>
        {/* Meta Pixel (Heidi 2026-11-29) — PRODUCTION ONLY, same rule as
         *  GloMap: only the real spacohk.com hostnames fire PageView, so the
         *  test site / previews never pollute the ad account. */}
        <Script id="meta-pixel" strategy="afterInteractive">{`
          if (location.hostname === 'spacohk.com' || location.hostname === 'www.spacohk.com') {
            !function(f,b,e,v,n,t,s)
            {if(f.fbq)return;n=f.fbq=function(){n.callMethod?
            n.callMethod.apply(n,arguments):n.queue.push(arguments)};
            if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
            n.queue=[];t=b.createElement(e);t.async=!0;
            t.src=v;s=b.getElementsByTagName(e)[0];
            s.parentNode.insertBefore(t,s)}(window, document,'script',
            'https://connect.facebook.net/en_US/fbevents.js');
            fbq('init', '${META_PIXEL_ID}');
            fbq('track', 'PageView');
          }
        `}</Script>
        {/* GloMap embed — PRODUCTION ONLY (Heidi 2026-09-30): loading it on
         *  the test site would pollute GloMap with fake / wrong-URL hits,
         *  so inject it only when served from the real spacohk.com domain.
         *  The test site (any other hostname) never loads it. */}
        <Script id="glomap-loader" strategy="afterInteractive">{`
          if (location.hostname === 'spacohk.com' || location.hostname === 'www.spacohk.com') {
            var s = document.createElement('script');
            s.src = 'https://glomap.vercel.app/api/embed/8QJthBF6X4PkAygU2GGm/glomap.js';
            s.async = true;
            document.head.appendChild(s);
          }
        `}</Script>
      </head>
      <body className="font-sans antialiased" suppressHydrationWarning>
        {/* Google Tag Manager (noscript) — must be the first child of <body>. */}
        <noscript>
          <iframe
            src={`https://www.googletagmanager.com/ns.html?id=${GTM_ID}`}
            height="0"
            width="0"
            style={{ display: 'none', visibility: 'hidden' }}
          />
        </noscript>
        {/* Meta Pixel (noscript) — server-rendered, so gate on the Vercel
         *  environment instead of the hostname (production deploys only). */}
        {isProductionDeploy && (
          <noscript>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              height="1"
              width="1"
              style={{ display: 'none' }}
              alt=""
              src={`https://www.facebook.com/tr?id=${META_PIXEL_ID}&ev=PageView&noscript=1`}
            />
          </noscript>
        )}

        {gtagId && (
          <>
            <Script
              src={`https://www.googletagmanager.com/gtag/js?id=${gtagId}`}
              strategy="afterInteractive"
            />
            <Script id="gtag-init" strategy="afterInteractive">{`
              window.dataLayer = window.dataLayer || [];
              function gtag(){dataLayer.push(arguments);}
              gtag('js', new Date());
              gtag('config', '${gtagId}');
            `}</Script>
          </>
        )}
        <NextIntlClientProvider messages={messages}>
          <AuthProvider>
            {/* Site-wide Organization schema — every page carries at
             *  least this JSON-LD node so schema coverage is 100%
             *  (AI-friendliness audit 2026-08). Page-specific nodes
             *  (LocalBusiness / FAQPage / Article) stack on top. */}
            <JsonLd data={[buildOrganizationLd(locale as 'zh' | 'en', orgBranches)]} />
            <VisitTracker />
            <Header />
            <SettlementDebtNotice />
            <main>{children}</main>
            <Footer />
          </AuthProvider>
        </NextIntlClientProvider>
        {/* Chatwoot chat bot — last thing in <body> on every page. */}
        <ChatwootWidget />
      </body>
    </html>
  );
}
