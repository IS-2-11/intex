// The only file that talks to Amazon Bedrock. A "provider" is any object with
//   async complete({ system, prompt, maxTokens, signal }) -> { text, tokensIn, tokensOut }
// that throws on failure. WHY this tiny interface: tests inject a fake provider, so no test (and no
// local run) ever calls real AWS, and swapping the model later touches only this file.
"use strict";

function createBedrockProvider({ region, modelId, client = null }) {
  let bedrock = client; // created on first use so tests and local runs never load the AWS SDK
  return {
    name: "bedrock",
    modelId,
    async complete({ system, prompt, maxTokens = 600, signal }) {
      const sdk = require("@aws-sdk/client-bedrock-runtime");
      // Credentials: the SDK default chain (the Elastic Beanstalk instance role). No keys anywhere.
      if (!bedrock) bedrock = new sdk.BedrockRuntimeClient({ region });
      // Converse is one API for any model. WHY a plain in-Region model id (not an inference profile):
      // the project may only use resources in its own Region.
      const out = await bedrock.send(
        new sdk.ConverseCommand({
          modelId,
          system: [{ text: system }],
          messages: [{ role: "user", content: [{ text: prompt }] }],
          inferenceConfig: { maxTokens, temperature: 0.2 }, // low temperature: we want steady, boring JSON
        }),
        { abortSignal: signal }
      );
      // Reasoning models can return "reasoningContent" blocks first; only plain text blocks count.
      const blocks = out?.output?.message?.content || [];
      const text = blocks.filter((b) => typeof b.text === "string").map((b) => b.text).join("").trim();
      return { text, tokensIn: out?.usage?.inputTokens ?? 0, tokensOut: out?.usage?.outputTokens ?? 0 };
    },
  };
}

// Provider for the app: only "bedrock" mode needs one ("rules" and "off" never call a model).
function createAiProvider(ai) {
  return ai.provider === "bedrock" ? createBedrockProvider({ region: ai.region, modelId: ai.modelId }) : null;
}

module.exports = { createBedrockProvider, createAiProvider };
