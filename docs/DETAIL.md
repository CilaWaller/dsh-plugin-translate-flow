# Translation Flow

A customizable, context-isolated translation flow for DeepSeek Harness.

## What it does

The plugin exposes one main panel: **Translation Flow**. You build a chain of translation modules
— each module is one prompt plus one model — and run them sequentially. The output of each module
feeds as the input to the next, so you can compose multi-step translation and polishing pipelines.

## Built-in modules

- **ZH → EN** — Chinese to English translation
- **EN → ZH** — English to Simplified Chinese translation
- **Academic Chinese polish** — refine Chinese text for academic tone
- **Academic English polish** — refine English text for clarity and academic tone

## Presets

Two one-click presets replace the chain with a precision round trip:

- **Chinese precision** — `ZH → EN → Academic English polish → EN → ZH`
- **English precision** — `EN → ZH → Academic Chinese polish → ZH → EN`

Each round trip translates out of the source language, polishes in the target language, and
translates back, so the polish effect is visible.

## Isolation

Every module is a separate model call carrying only its own prompt and its own input. No session
history, no tools, no other plugin context reaches the model. The panel shows an isolation badge
for each module that reports exactly what was sent: message count, tool schemas, session state,
prompt and input character counts, and token usage.

## Model routing

Each module can choose its own provider and model. When a module does not name one, the panel
falls back to the loader row's durable default, then to the session's configured agent model.

## Agent tool

The plugin also registers a `translate_flow` agent tool that runs the same isolated chain from
agent context. Omit `steps` to run the built-in English precision chain.
