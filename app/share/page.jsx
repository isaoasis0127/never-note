import { Suspense } from "react";
import ShareClient from "./ShareClient";

// A share link carries its secret token in the query string, so:
//  - never index it
//  - never send the URL as a Referer when someone clicks a link
//    inside the shared note (that would hand the token to that site)
export const metadata = {
  title: "共有されたノート",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function SharePage() {
  // ShareClient reads ?t=<token> via useSearchParams, which Next.js
  // requires to be inside Suspense for static export.
  return (
    <Suspense fallback={null}>
      <ShareClient />
    </Suspense>
  );
}
