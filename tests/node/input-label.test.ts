import assert from "node:assert/strict";
import test from "node:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import Input from "../../components/ui/Input";

function labelFor(markup: string): string[] {
  return [...markup.matchAll(/<label\b[^>]*\bfor="([^"]*)"/g)].map((m) => m[1]);
}

function inputIds(markup: string): string[] {
  return [...markup.matchAll(/<input\b[^>]*\bid="([^"]*)"/g)].map((m) => m[1]);
}

test("label is linked to the input through a generated id", () => {
  const markup = renderToStaticMarkup(createElement(Input, { label: "Market question" }));

  const [forValue] = labelFor(markup);
  const [idValue] = inputIds(markup);
  assert.ok(forValue, `label has no for attribute: ${markup}`);
  assert.ok(idValue, `input has no id attribute: ${markup}`);
  assert.equal(forValue, idValue);
});

test("a caller id is kept and used by the label", () => {
  const markup = renderToStaticMarkup(createElement(Input, { label: "Stake", id: "stake-amount" }));

  assert.deepEqual(labelFor(markup), ["stake-amount"]);
  assert.deepEqual(inputIds(markup), ["stake-amount"]);
  assert.equal(markup.match(/\bid="/g)?.length, 1);
});

test("two inputs on one page get different generated ids", () => {
  const markup = renderToStaticMarkup(
    createElement(
      Fragment,
      null,
      createElement(Input, { label: "First" }),
      createElement(Input, { label: "Second" }),
    ),
  );

  const fors = labelFor(markup);
  const ids = inputIds(markup);
  assert.equal(ids.length, 2);
  assert.deepEqual(fors, ids);
  assert.notEqual(ids[0], ids[1]);
});

test("an input without a label still renders and has no label", () => {
  const markup = renderToStaticMarkup(createElement(Input, { placeholder: "x" }));

  assert.doesNotMatch(markup, /<label\b/);
  assert.match(markup, /<input\b[^>]*placeholder="x"/);
});

test("the decorative dot is hidden from the accessible name", () => {
  const markup = renderToStaticMarkup(createElement(Input, { label: "Yes", dot: "#0f0" }));

  assert.match(markup, /<span\b[^>]*aria-hidden="true"[^>]*><\/span>/);
  const labelText = markup
    .match(/<label\b[^>]*>([\s\S]*?)<\/label>/)?.[1]
    .replace(/<[^>]+>/g, "");
  assert.equal(labelText, "Yes");
});
