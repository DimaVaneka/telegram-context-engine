# Demo with fictional conversations

## Run the evaluation locally

```bash
npm ci
npm run eval:lore
```

The 15 [fixtures](../eval/group-lore.json) cover archive retrieval, follow-ups, quoted replies, aliases, uncertainty, and group isolation. The runner inspects what the bot actually puts in the model prompt. With the default local stub it measures context assembly. The optional live mode measures generated answers against the fixture rubric. [Evaluation guide](lore-evaluation.md)

## See how the bot combines a picture and chat history

![Fictional demo image showing an orange umbrella and the name Café Mayak](../examples/umbrella-demo.png)

In the demo archive, Vera left an orange umbrella at Café Mayak and went back for it in the rain.

**Prompt (English translation)** “What do you see in the picture, and which story from our group does it bring to mind?”

**Haiku reply (English translation)** “The picture shows an orange umbrella canopy with a dark-blue hooked handle against a light-blue background. The text at the bottom reads ‘Café Mayak.’ That looks a lot like Vera's story. She left an orange umbrella at Café Mayak and went back for it in the downpour. Apparently the umbrella is the logo now.”

This smoke run used real Claude calls, local embeddings, a fictional archive in memory, and a Telegram transport stub. The bot extracted the image details, retrieved the old message, and replied in 7.09 seconds. The estimated cost was $0.00105 across two model calls.

## Try it in Telegram

After [deployment](deployment.md), attach the picture and mention your bot in the caption, or reply to a picture with `/ask@YourBotUsername Объясни мем по-нашему` (“Explain this meme in the context of our group”). For a two-turn memory check, first tell the bot you have an orange umbrella, then ask what color it was in the same topic.
