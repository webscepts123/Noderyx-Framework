# SEO, mobile, and performance

## Lightspeed production mode

Always run the public server with `NODE_ENV=production`. Noderyx then caches
view discovery, parsed `.noderframe` trees, static file reads, hashes, and both
Gzip/Brotli asset variants. Cache sizes are bounded for low-memory servers.
Dynamic HTML uses low-CPU Gzip, while static CSS and JavaScript use cached
Brotli when the browser supports it.

The framework targets Google's current Core Web Vitals priorities: quick main
content rendering, responsive interactions, and stable layout. Application
authors still need to provide image `width` and `height`, avoid oversized hero
media, keep above-the-fold content small, and test the production HTTPS URL in
PageSpeed Insights because real-user results depend on each page's content and
hosting.

Noderyx Framework compiles `.noderframe` templates into server-side HTML, which allows search engines to
read page content without waiting for client-side JavaScript.

## Required production variables

Set these on cPanel or AWS:

```env
SITE_NAME=Your Brand
SITE_URL=https://www.example.com
SITE_DESCRIPTION=A concise description of the website.
NODE_ENV=production
```

`SITE_URL` must be the final HTTPS origin without a trailing slash. It is used
for canonical URLs, `robots.txt`, and `sitemap.xml`.

## Your logo

Give Noderyx one PNG and it makes every picture from it:

```bash
npx noderyx logo my-logo.png
```

This checks the file and saves it as `public/logo.png`. Copying it there yourself
works too. Use a square image of at least 512×512, ideally with a transparent
background; the limit is 4096×4096 and 10 MB. Export JPG, SVG, or WebP artwork as
PNG first.

| Where it appears | What Noderyx adds |
| --- | --- |
| Browser tab and search results | `<link rel="icon">` and `/favicon.ico` |
| Phone home screen, installed web app | `apple-touch-icon` and the web app manifest |
| Links shared on social networks and in chats | `og:image` (1200×630) and `twitter:card` |
| Google's logo for your organization | `Organization` data on the home page |
| Your own pages | `{{logo}}`, along with `{{siteName}}` |
| Mobile and desktop apps | icons and splash screen, at the next build |

`SITE_URL` must be your public address: shared images and search data are left out
without it. Google and social networks decide for themselves whether and when to
show a new logo, and can take days or weeks to look again.

**To change the logo**, run the command again or replace the file. The running
site picks it up within seconds, and new addresses keep browsers from showing the
old one. Rebuild mobile and desktop apps to update them.

In a view, show the logo with a fallback:

```text
a.cool-brand href="/"
  if logo
    img.cool-brand-logo src="{{logo}}" alt="" width="32" height="32"
  else
    span.cool-brand-mark "A"
  span "{{siteName}}"
```

Settings, all optional:

| Setting | Meaning |
| --- | --- |
| `SITE_LOGO=public/brand.png` | use another file |
| `SITE_LOGO_BACKGROUND="#ffffff"` | background where one is needed, such as iOS icons and shared images. Noderyx picks a readable one by itself |
| `noderyx({ logo: false })` | do not use a logo |
| `mobile.apps.admin.logo` in `noderyx.config.js` | another logo for one mobile app |

Your own pictures always win: a page's own `rel="icon"` or `og:image` tag,
`public/favicon.ico`, and files such as `public/icons/icon-512.png`. Pages compiled
to static HTML with `noderyx build` do not get these tags; add them to the view.

## Page checklist

- Give every page one descriptive `h1` and a unique `title`.
- Give every indexable page a unique meta description.
- Use semantic tags such as `main`, `nav`, `article`, and `footer`.
- Give meaningful images an `alt` attribute plus explicit `width` and `height`.
- Use `loading="lazy"` on below-the-fold images, but not the main hero image.
- Keep link text descriptive and ensure controls work with a keyboard.
- Add every public route to the sitemap when new pages are created.

## Built-in performance behavior

- Brotli or gzip compression for HTML, CSS-compatible text, JSON, JS, and XML.
- ETags and `304 Not Modified` responses for generated responses.
- Production caching for files under `/public/`.
- Mobile viewport metadata and responsive Cool.css components.
- Reduced-motion accessibility support.
- Deferred development live-reload JavaScript.

Use hashed asset filenames before setting year-long immutable caching. The
current one-day cache avoids stale deployments while still improving repeat
visits.

## Measure before launch

Run Chrome Lighthouse against the production HTTPS URL in mobile mode. Also
check Google Search Console after ownership verification. Aim for good Core Web
Vitals, but diagnose the individual LCP, INP, and CLS findings instead of
optimizing only for a numeric score.
