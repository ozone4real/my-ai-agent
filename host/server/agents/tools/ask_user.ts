import { tool } from "langchain";
import { z } from "zod";
import { elicit } from "../../services/elicitation.js";

const answerSchema = z.object({
  response: z.string().describe("Your answer"),
});

export const askUser = tool(
  async ({ question }) => {
    const answer = await elicit(question, z.toJSONSchema(answerSchema));
    if (answer.action === "decline") throw new Error("The user declined to answer.");
    if (answer.action === "cancel") {
      throw new Error("The user dismissed the question without answering.");
    }

    // Client-supplied — validate before trusting it.
    const parsed = answerSchema.safeParse(answer.content);
    if (!parsed.success) throw new Error("The user's answer did not match the requested shape.");
    return parsed.data.response;
  },
  {
    name: "ask-user",
    description: "Ask the user for information needed to continue, and wait for the answer",
    schema: z.object({
      question: z.string().describe("The question to put to the user"),
    }),
  }
);
