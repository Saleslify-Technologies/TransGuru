import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildSite, renderTemplate } from "./build.mjs";
import { checkPublishedDirectory } from "./check-links.mjs";
import { siteLocales, sitePages } from "./site-locales.mjs";

async function fixture(context, untranslated = false) {
  const project = await mkdtemp(path.join(os.tmpdir(), "transguru-i18n-"));
  context.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(path.join(project, "templates"), { recursive: true });
  await mkdir(path.join(project, "assets", "icons"), { recursive: true });
  for (const name of ["translate", "caret-down", "check"])
    await writeFile(
      path.join(project, "assets", "icons", name + ".svg"),
      "fixture",
    );
  const template = `<html lang="{{locale}}" dir="{{direction}}"><head>{{seoLinks}}</head><body>
    {{languagePicker}}
    <h1 id="scope">{{page.title}}</h1><a href="privacy.html#scope">{{page.link}}</a>
    <script type="application/json" id="app-config">{{appConfig}}</script>
  </body></html>`;
  for (const page of sitePages)
    await writeFile(path.join(project, "templates", page.file), template);
  for (const locale of siteLocales) {
    const directory = path.join(project, "locales", locale.id);
    await mkdir(directory, { recursive: true });
    for (const page of sitePages)
      await writeFile(
        path.join(directory, page.name + ".json"),
        JSON.stringify({
          "page.title":
            untranslated && locale.id === "en"
              ? "尚未翻译"
              : `Title ${locale.id}`,
          "page.link": `Privacy ${locale.id}`,
        }),
      );
    await writeFile(
      path.join(directory, "app.json"),
      JSON.stringify({ closeMenu: `Close ${locale.id}` }),
    );
  }
  return project;
}

test("renderer rejects a missing localized value", () => {
  assert.throws(
    () =>
      renderTemplate("<h1>{{title}}</h1><p>{{body}}</p>", { title: "Title" }),
    /missing values: body/,
  );
});

test("build rejects untranslated Chinese copy in the English locale", async (context) => {
  const project = await fixture(context, true);
  await assert.rejects(
    buildSite({ projectDirectory: project }),
    /home English locale still contains Chinese text/,
  );
});

test("build emits 45 pages, reciprocal language links, RTL, and valid fragments", async (context) => {
  const project = await fixture(context);
  const output = path.join(project, "dist");
  await buildSite({ projectDirectory: project });
  for (const locale of siteLocales)
    for (const page of sitePages) {
      const html = await readFile(
        path.join(output, locale.outputDirectory, page.file),
        "utf8",
      );
      assert.ok(html.includes(`lang="${locale.lang}" dir="${locale.dir}"`));
      assert.equal((html.match(/data-language-switch/g) || []).length, 15);
      assert.equal((html.match(/hreflang="x-default"/g) || []).length, 1);
      assert.ok(html.includes('href="privacy.html#scope"'));
      assert.doesNotMatch(html, /{{[^}]+}}/);
    }
  const arabic = await readFile(
    path.join(output, "ar", "privacy.html"),
    "utf8",
  );
  assert.ok(arabic.includes('href="../de/privacy.html"'));
  assert.ok(arabic.includes('src="../assets/icons/translate.svg"'));
  const english = await readFile(path.join(output, "index.html"), "utf8");
  assert.ok(english.includes('<html lang="en" dir="ltr">'));
  const sitemap = await readFile(path.join(output, "sitemap.xml"), "utf8");
  assert.equal((sitemap.match(/<url>/g) || []).length, 45);
  assert.deepEqual((await checkPublishedDirectory(output)).errors, []);
});

test("build fails on a missing locale entry before publishing", async (context) => {
  const project = await fixture(context);
  await writeFile(
    path.join(project, "locales", "fr", "privacy.json"),
    JSON.stringify({ "page.title": "Titre" }),
  );
  await assert.rejects(
    buildSite({ projectDirectory: project }),
    /fr\/privacy locale keys differ.*page.link/,
  );
});

function extractJsonLdBlocks(html) {
  const blocks = [];
  const pattern =
    /<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/giu;
  for (const match of html.matchAll(pattern)) {
    blocks.push(JSON.parse(match[1]));
  }
  return blocks;
}

test("production build emits valid SoftwareApplication & FAQPage JSON-LD, Google Play links, A2A route, matrix, and no All files access", async (context) => {
  const output = await mkdtemp(path.join(os.tmpdir(), "transguru-prod-"));
  context.after(() => rm(output, { recursive: true, force: true }));
  await buildSite({ outputDirectory: output });

  const playUrl =
    "https://play.google.com/store/apps/details?id=com.transguru.phonetransfer";
  const staleStoragePattern =
    /\ball\s+files\s+access\b|MANAGE_EXTERNAL_STORAGE/iu;

  for (const localePath of ["", "zh", "es", "ar"]) {
    const html = await readFile(
      path.join(output, localePath, "index.html"),
      "utf8",
    );
    const jsonLd = extractJsonLdBlocks(html);
    assert.equal(jsonLd.length, 2, `${localePath || "en"} should emit 2 JSON-LD blocks`);

    const appLd = jsonLd.find((item) => item["@type"] === "SoftwareApplication");
    assert.ok(appLd, `${localePath || "en"} missing SoftwareApplication JSON-LD`);
    assert.equal(appLd.name, "TransGuru: Chat Transfer");
    assert.equal(appLd.applicationCategory, "UtilitiesApplication");
    assert.equal(appLd.operatingSystem, "Android 8.0+");
    assert.equal(appLd.softwareVersion, "1.0.1");
    assert.equal(appLd.downloadUrl, playUrl);
    assert.deepEqual(appLd.inLanguage, ["en", "zh-Hans"]);
    assert.equal(appLd.publisher?.["@type"], "Organization");
    assert.equal(appLd.publisher?.name, "Saleslify Technologies");
    assert.ok(Array.isArray(appLd.sameAs) && appLd.sameAs.includes(playUrl));
    assert.ok(
      Array.isArray(appLd.offers) &&
        appLd.offers.some((offer) => offer.price === "0") &&
        appLd.offers.some((offer) => offer.name === "TransGuru Pro"),
    );

    const faqLd = jsonLd.find((item) => item["@type"] === "FAQPage");
    assert.ok(faqLd, `${localePath || "en"} missing FAQPage JSON-LD`);
    assert.equal(faqLd.mainEntity.length, 8);
    for (const q of faqLd.mainEntity) {
      assert.equal(q["@type"], "Question");
      assert.ok(q.name.length > 0);
      assert.equal(q.acceptedAnswer?.["@type"], "Answer");
      assert.ok(q.acceptedAnswer?.text.length > 0);
      assert.doesNotMatch(q.name, /<[^>]+>/u);
      assert.doesNotMatch(q.acceptedAnswer.text, /<[^>]+>/u);
    }

    assert.ok(html.includes(`href="${playUrl}"`), `${localePath || "en"} missing Google Play link`);
    assert.ok(html.includes('data-route="a2a"'), `${localePath || "en"} missing A2A route tab`);
    assert.ok(html.includes('<option value="a2a">'), `${localePath || "en"} missing A2A checklist option`);
    assert.ok(html.includes('class="data-matrix"'), `${localePath || "en"} missing supported/excluded data matrix`);
    assert.doesNotMatch(html, staleStoragePattern);
    assert.doesNotMatch(
      faqLd.mainEntity[4].acceptedAnswer.text,
      /with advertising ID collection disabled|advertising IDs are not collected|广告\s*ID\s*收集已关闭|已停用廣告\s*ID\s*收集|تم تعطيل جمع معرف الإعلان|تم تعطيل معرف الإعلان/iu,
    );
  }

  for (const legalFile of [
    "privacy.html",
    "terms.html",
    path.join("zh", "privacy.html"),
    path.join("es", "privacy.html"),
  ]) {
    const legalHtml = await readFile(path.join(output, legalFile), "utf8");
    assert.ok(legalHtml.includes(`href="${playUrl}"`), `${legalFile} missing Google Play footer link`);
    assert.doesNotMatch(legalHtml, staleStoragePattern);
    if (legalFile.endsWith("privacy.html")) {
      assert.ok(legalHtml.includes("AD_ID"), `${legalFile} missing AD_ID disclosure`);
      assert.ok(
        legalHtml.includes("AdvertiserIDCollectionEnabled"),
        `${legalFile} missing scoped Facebook AdvertiserIDCollectionEnabled disclosure`,
      );
    }
  }
});
