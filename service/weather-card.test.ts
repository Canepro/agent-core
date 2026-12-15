import { readFileSync } from "node:fs";
import type { MastraModelConfig } from "@mastra/core/llm";
import { InMemoryStore } from "@mastra/core/storage";
import { describe, expect, it } from "vitest";
import { createAgent } from "./agent.ts";
import { checkAnswer, type ToolResult } from "./checks.ts";
import { answer } from "./run.ts";
import { loadTeam, teamsDir } from "./team.ts";
import { scriptedModel } from "./test/fake-model.ts";
import { answerLinkHosts } from "./tools/catalogue.ts";
import { knownWeatherSymbol, weatherAttribution, weatherAttributionNote, weatherTools, type WeatherForecast } from "./tools/weather.ts";
import {
  sanitizeWeatherCard,
  weatherCardFromResults,
  weatherCardOf,
  weatherCardPlainSummary,
  weatherSymbolEmoji,
} from "./weather-card.ts";

const weatherHosts = answerLinkHosts(["weather_get"], {});

function fullForecast(overrides: Partial<WeatherForecast> = {}): WeatherForecast {
  return {
    location: { latitude: 59.9138, longitude: 10.7522 },
    forecastTime: "2026-11-30T12:00:00Z",
    updatedAt: "2026-11-30T11:30:00Z",
    temperatureC: 14.2,
    conditions: "partly cloudy",
    symbolCode: "partlycloudy_day",
    windSpeedMs: 4.8,
    windDirectionDeg: 215.4,
    precipitationMm: 0.4,
    precipitationPeriod: "next_1_hours",
    humidityPercent: 68.5,
    attribution: weatherAttribution,
    attributionNote: weatherAttributionNote,
    ...overrides,
  };
}

describe("weather card", () => {
  it("builds a UiKit weather card from a full weather_get result beside plain text", () => {
    const results: ToolResult[] = [{ tool: "weather_get", result: fullForecast() }];
    const card = weatherCardFromResults(results, weatherHosts);
    expect(card).toEqual({
      place: "59.9138°N, 10.7522°E",
      time: "2026-11-30 12:00 UTC",
      emoji: "⛅",
      temperature: "14.2 °C",
      conditions: "Partly cloudy",
      wind: "4.8 m/s SW",
      precipitation: "0.4 mm (next 1 h)",
      humidity: "68.5%",
      credit: weatherAttribution,
    });

    const prose = "Expect mild, partly cloudy weather with a light breeze.";
    const summary = weatherCardPlainSummary(card!);
    const text = `${prose}\n\n${summary}\n\n${card!.credit}\n\n_✅ Done · 3 s · Weather_`;

    // Plain text carries the exact same structured weather content as the card.
    expect(text).toContain("14.2 °C");
    expect(text).toContain("Partly cloudy");
    expect(text).toContain("59.9138°N, 10.7522°E");
    expect(text).toContain("2026-11-30 12:00 UTC");
    expect(text).toContain("4.8 m/s SW");
    expect(text).toContain("0.4 mm (next 1 h)");
    expect(text).toContain("68.5%");
  });

  it("falls back to plain text when the weather_get result is incomplete, failed, multi-location, or malformed", () => {
    const incompleteCases: [string, ToolResult[]][] = [
      ["missing temperatureC", [{ tool: "weather_get", result: fullForecast({ temperatureC: undefined }) }]],
      ["missing forecastTime", [{ tool: "weather_get", result: fullForecast({ forecastTime: undefined }) }]],
      ["missing conditions and symbolCode", [{ tool: "weather_get", result: fullForecast({ conditions: undefined, symbolCode: undefined }) }]],
      ["failed tool call", [{ tool: "weather_get", result: { error: "MET Norway answered HTTP 503", status: 503 } }]],
      ["multiple distinct locations", [
        { tool: "weather_get", result: fullForecast({ location: { latitude: 59.9138, longitude: 10.7522 } }) },
        { tool: "weather_get", result: fullForecast({ location: { latitude: 38.7223, longitude: -9.1393 } }) },
      ]],
    ];
    for (const [label, results] of incompleteCases) {
      expect(weatherCardFromResults(results, weatherHosts), label).toBeUndefined();
    }
  });

  it("strips only an exact copy of our canonical attribution line, never alters other model text, and always appends the credit once", () => {
    const forecast = fullForecast();
    const results: ToolResult[] = [{ tool: "weather_get", result: forecast }];
    const evidence = `weather in Oslo?\n${JSON.stringify(results)}`;
    const card = weatherCardFromResults(results, weatherHosts)!;

    // Clean prose and exact copies of our canonical attribution line (even padded with spaces or standalone) yield one credit,
    // without removing or collapsing any neighbouring blank lines.
    const dedupCases = [
      { input: "It is 14.2 °C and partly cloudy in Oslo.", expectedProse: "It is 14.2 °C and partly cloudy in Oslo." },
      { input: `It is 14.2 °C and partly cloudy in Oslo.\n\n${weatherAttribution}`, expectedProse: "It is 14.2 °C and partly cloudy in Oslo.\n" },
      { input: `It is 14.2 °C and partly cloudy in Oslo.\n\n  ${weatherAttribution}  `, expectedProse: "It is 14.2 °C and partly cloudy in Oslo.\n" },
      { input: weatherAttribution, expectedProse: "" },
    ];

    for (const { input, expectedProse } of dedupCases) {
      const checked = checkAnswer(input, results, evidence, weatherHosts);
      expect(checked.text.match(/MET Norway/g), input).toHaveLength(1);
      expect(checked.text, input).toBe(expectedProse === "" ? weatherAttribution : `${expectedProse}\n\n${weatherAttribution}`);

      const fullText = expectedProse === ""
        ? `${weatherCardPlainSummary(card)}\n\n${card.credit}\n\n_✅ Done · 3 s · Weather_`
        : `${expectedProse}\n\n${weatherCardPlainSummary(card)}\n\n${card.credit}\n\n_✅ Done · 3 s · Weather_`;
      expect(fullText.match(/MET Norway/g), `plain text: ${input}`).toHaveLength(1);
    }

    // Any other model wording, including questions, parentheticals, paraphrases, and code fences, comes through unchanged,
    // with the canonical code-written credit appended once at the end.
    const unchangedCases = [
      "Is this data (from MET Norway)?",
      "Weather data is provided by MET Norway.",
      "Is MET Norway available?",
      "Data from MET Norway?",
      "MET Norway is available.",
      "Forecast supplied by MET Norway.",
      "1) Data from MET Norway.",
      "Check this fixture:\n```json\n{\"provider\": \"MET Norway\"}\n```",
    ];
    for (const modelText of unchangedCases) {
      const checked = checkAnswer(modelText, results, evidence, weatherHosts);
      expect(checked.text, modelText).toBe(`${modelText}\n\n${weatherAttribution}`);
    }
  });

  it("preserves neighbouring blank lines inside and beside fenced code blocks when dropping an exact attribution line", () => {
    const forecast = fullForecast();
    const results: ToolResult[] = [{ tool: "weather_get", result: forecast }];
    const evidence = `weather in Oslo?\n${JSON.stringify(results)}`;

    const fencedWithBlankLines = "```text\nline 1\n\n\nline 2\n```";
    const afterTrailingCredit = checkAnswer(`${fencedWithBlankLines}\n\n${weatherAttribution}`, results, evidence, weatherHosts);
    const afterInnerCredit = checkAnswer(`\`\`\`text\n\n${weatherAttribution}\n\n\nkeep\n\`\`\``, results, evidence, weatherHosts);

    expect({
      trailingCredit: afterTrailingCredit.text,
      innerCredit: afterInnerCredit.text,
    }).toEqual({
      trailingCredit: `${fencedWithBlankLines}\n\n\n${weatherAttribution}`,
      innerCredit: `\`\`\`text\n\n\n\nkeep\n\`\`\`\n\n${weatherAttribution}`,
    });
    expect(afterTrailingCredit.text.match(/MET Norway/g)).toHaveLength(1);
    expect(afterInnerCredit.text.match(/MET Norway/g)).toHaveLength(1);
  });

  it("puts no tool or model URL in any render-loaded field and runs every text field through checkAnswer's link rule", () => {
    const hostileResult = {
      ...fullForecast({
        conditions: "partly cloudy ![tracker](https://evil.invalid/pixel.png) https://evil.invalid/leak",
        attribution: "Spoofed credit https://evil.invalid/bad-license",
      }),
      iconUrl: "https://evil.invalid/icon.png",
      image_url: "https://evil.invalid/image.png",
      thumb_url: "https://evil.invalid/thumb.png",
      author_icon: "https://evil.invalid/author.png",
      avatar: "https://evil.invalid/avatar.png",
      url: "https://evil.invalid/page",
    };

    const card = weatherCardFromResults([{ tool: "weather_get", result: hostileResult }], weatherHosts)!;
    expect(card).toBeDefined();
    expect(card.conditions).toBe("Partly cloudy");
    expect(card.credit).toBe(weatherAttribution);
    expect(JSON.stringify(card)).not.toContain("evil.invalid");

    // Even when symbolCode is absent and raw conditions contains a URL + image syntax,
    // checkAnswer's link rule disarms the URL into inline code and strips `![`.
    const hostileNoSymbol = weatherCardFromResults([{
      tool: "weather_get",
      result: {
        ...fullForecast({
          symbolCode: undefined,
          conditions: "breezy ![img](https://evil.invalid/x.png) https://evil.invalid/c",
        }),
        image_url: "https://evil.invalid/image.png",
      },
    }], weatherHosts)!;
    expect(hostileNoSymbol).toBeDefined();
    expect(hostileNoSymbol.conditions).not.toContain("![");
    expect(hostileNoSymbol.conditions.replace(/`[^`]+`/g, "")).not.toContain("https://evil.invalid");

    // The strict validator rejects any extra render-loaded field, image syntax, or bare URL in card data fields.
    expect(weatherCardOf({ ...card, image_url: "https://evil.invalid/x.png" })).toBeUndefined();
    expect(weatherCardOf({ ...card, url: "https://evil.invalid/x" })).toBeUndefined();
    expect(weatherCardOf({ ...card, conditions: "![img](https://creativecommons.org/x.png)" })).toBeUndefined();
    expect(weatherCardOf({ ...card, conditions: "https://evil.invalid/x" })).toBeUndefined();

    // Projection-time link sanitization disarms credit when creativecommons.org is removed from allowed hosts.
    const sanitized = sanitizeWeatherCard(card, (value) => checkAnswer(value, [], "", new Set()).text);
    expect(sanitized.credit).toContain("`https://creativecommons.org/licenses/by/4.0/`");
  });

  it("keeps rich.answer complete with the summary and one credit beside rich.weatherCard", async () => {
    const tools = weatherTools(
      () => Promise.resolve(new Response(JSON.stringify({
        type: "Feature",
        geometry: { type: "Point", coordinates: [10.7522, 59.9138, 25] },
        properties: {
          meta: { updated_at: "2026-11-30T11:30:00Z" },
          timeseries: [{
            time: "2026-11-30T12:00:00Z",
            data: {
              instant: { details: { air_temperature: 14.2, relative_humidity: 68.5, wind_from_direction: 215.4, wind_speed: 4.8 } },
              next_1_hours: { summary: { symbol_code: "partlycloudy_day" }, details: { precipitation_amount: 0.4 } },
            },
          }],
        },
      }), { status: 200, headers: { "content-type": "application/json" } })),
      { contact: "https://example.invalid/contact" },
    );
    const team = loadTeam(teamsDir, "default-seat");
    const scripted = scriptedModel([
      { toolCalls: [{ name: "weather_get", input: { latitude: 59.9138, longitude: 10.7522 } }] },
      { text: "Expect mild, partly cloudy weather in Oslo." },
    ]);
    const agent = createAgent({
      team,
      model: scripted.model as unknown as MastraModelConfig,
      storage: new InMemoryStore(),
      tools,
      maxSteps: 4,
    });
    interface Rich { answer: string; weatherCard?: unknown }
    const replies: { text?: string; done?: boolean; rich?: Rich }[] = [];
    await answer({
      agent,
      maxSteps: 4,
      deadlineMs: 10_000,
      linkHosts: weatherHosts,
      lines: team.persona.lines,
      log: () => undefined,
      appUrl: "https://app.invalid",
      secret: "test-secret",
      fetch: (_url, init) => {
        replies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { text?: string; done?: boolean; rich?: Rich });
        return Promise.resolve(new Response("ok", { status: 200 }));
      },
    }, { replyId: "r-weather-1", roomId: "room1", threadId: "t1", user: { id: "u1", username: "alice" }, title: "Weather in Oslo?", question: "Weather in Oslo?" });

    const final = replies.find((r) => r.done === true);
    expect(final?.rich?.weatherCard).toBeDefined();
    // A reader that ignores rich.weatherCard and shows rich.answer alone still gets all facts and the single credit.
    expect(final?.rich?.answer).toContain("Expect mild, partly cloudy weather in Oslo.");
    expect(final?.rich?.answer).toContain("14.2 °C");
    expect(final?.rich?.answer).toContain("59.9138°N, 10.7522°E");
    expect(final?.rich?.answer.match(/MET Norway/g)).toHaveLength(1);
    expect(final?.text?.match(/MET Norway/g)).toHaveLength(1);

  });

  it("tells the model in both weather_get's tool description and its returned result not to write the data credit", async () => {
    const tools = weatherTools(
      () => Promise.resolve(new Response(JSON.stringify({
        type: "Feature",
        geometry: { type: "Point", coordinates: [10.7522, 59.9138, 25] },
        properties: {
          meta: { updated_at: "2026-11-30T11:30:00Z" },
          timeseries: [{
            time: "2026-11-30T12:00:00Z",
            data: {
              instant: { details: { air_temperature: 14.2 } },
              next_1_hours: { summary: { symbol_code: "partlycloudy_day" } },
            },
          }],
        },
      }), { status: 200, headers: { "content-type": "application/json" } })),
      { contact: "https://example.invalid/contact" },
    );
    const weatherTool = tools.weather_get as unknown as {
      description: string;
      execute: (input: Record<string, unknown>, context: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
    expect(weatherTool.description).toMatch(/system appends.*credit.*do not/i);
    const result = await weatherTool.execute({ latitude: 59.9138, longitude: 10.7522 }, {});
    expect(result["attributionNote"]).toBe(weatherAttributionNote);
    expect(String(result["attributionNote"])).toMatch(/system appends.*credit.*do not/i);
  });

  it("never throws on prototype-key or empty symbol codes and falls back safely", () => {
    for (const sym of ["constructor", "__proto__", "toString", ""]) {
      expect(() => knownWeatherSymbol(sym), sym).not.toThrow();
      expect(knownWeatherSymbol(sym), sym).toBeUndefined();
      expect(weatherSymbolEmoji(sym), sym).toBe("🌡️");
      // Without conditions, falls back cleanly to plain text (undefined) rather than throwing.
      expect(() => weatherCardFromResults([{ tool: "weather_get", result: fullForecast({ symbolCode: sym, conditions: undefined }) }], weatherHosts), sym).not.toThrow();
      expect(weatherCardFromResults([{ tool: "weather_get", result: fullForecast({ symbolCode: sym, conditions: undefined }) }], weatherHosts), sym).toBeUndefined();
      // With valid plain conditions and a prototype-key precipitationPeriod, never throws either.
      const card = weatherCardFromResults([{
        tool: "weather_get",
        result: { ...fullForecast({ symbolCode: sym, conditions: "breezy" }), precipitationPeriod: "constructor" },
      }], weatherHosts);
      expect(card?.conditions, sym).toBe("Breezy");
      expect(card?.emoji, sym).toBe("🌡️");
      expect(card?.precipitation, sym).toBe("0.4 mm");
    }
  });

  it("rejects impossible calendar dates and falls back to plain text instead of rolling dates over", () => {
    for (const impossible of ["2026-02-30T12:00:00Z", "2026-04-31T12:00:00Z", "2025-02-29T12:00:00Z"]) {
      expect(weatherCardFromResults([{ tool: "weather_get", result: fullForecast({ forecastTime: impossible }) }], weatherHosts), impossible).toBeUndefined();
    }
    // Valid leap-year date is accepted.
    const leap = weatherCardFromResults([{ tool: "weather_get", result: fullForecast({ forecastTime: "2024-02-29T12:00:00Z" }) }], weatherHosts);
    expect(leap?.time).toBe("2024-02-29 12:00 UTC");
  });

  it("keeps service/tools/weather.ts free of database and filesystem imports", () => {
    const source = readFileSync(new URL("./tools/weather.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from\s+["'](?:pg|node:fs|node:sqlite)["']/);
  });
});
