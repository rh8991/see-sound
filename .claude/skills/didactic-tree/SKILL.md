---
name: didactic-tree
description: Build or update a Hebrew right-to-left didactic tree (עץ דידקטי) for a lesson plan or museum activity plan (מערך), drawn as a title box → learning goals (מטרות) → optional sub-goals → activities (הדגמה / הסבר / התנסות / סיכום). Produces a PNG for docs and slides plus an editable draw.io file. Use this whenever the user mentions עץ דידקטי, a didactic or pedagogical tree, a goals→activities diagram, or asks to update the tree after the lesson plan changed, even if they only send an image of an old tree and say "update this".
---

# Didactic tree (עץ דידקטי)

A didactic tree shows why each activity in a lesson exists. The activity name is at the top right. Below it a trunk leads to the learning goals, and each goal points to the activities that serve it. Instructors read it right to left, in Hebrew, so the layout follows that direction. The look is plain: black boxes, black lines and arrowheads, no colour. This matches the trees already printed in Technoda lesson plans.

## Workflow

1. **Get the content from the lesson plan, not from the old picture.** An image of an old tree shows the style and the earlier structure. The source of truth is the current plan:
   - Goals come from its "מטרות" list. Keep the plan's exact wording, starting with "התלמיד ...".
   - Activities come from its parts/sections ("תקציר" or the numbered חלקים).
   - Use a **sub-goal** when one goal is broad and some activities serve a narrower aim within it. A common case: "kinds of wave properties and units" under "sound is a wave".
2. **Map every activity to exactly one goal or sub-goal.** Each part of the plan should appear once. If a part fits no goal, tell the user rather than inventing a goal. Order activities by part number, and put the part number in `part`; it appears as a small "חלק N" tag, which makes the tree easy to cross-check against the plan.
3. **Keep labels short.** Use "type: name" plus at most a short parenthetical, such as "(מצגת + אוסצילוסקופ חי)". Long sentences belong in the plan, not the tree. If the script reports `shrunkText`, shorten those labels.
4. **Write the spec as JSON and run the script:**

   ```bash
   node <skill>/scripts/build_tree.js tree.json out/didactic-tree
   ```

   The script writes `out/didactic-tree.png` (2× scale), `.drawio` and `.html`. It needs Node and Playwright with Chromium; without Playwright it still writes the .drawio and .html files.
5. **Look at the PNG before delivering it.** Check that:
   - the Hebrew is not mirrored;
   - parentheses open on the right side;
   - no text overlaps a "חלק" tag;
   - every arrow ends at a box.
6. **Deliver.**
   - Save the spec, PNG and .drawio next to the lesson-plan material so the next update starts from the spec.
   - If the plan is a Google Doc, replace the old tree image in place. Insert the new one with `insertInlineImage` from a public URL, for example the raw GitHub URL of the committed PNG, about 468 pt wide, then delete the old inline object. Use a guarded batch and re-read the Doc to verify.
   - The .drawio opens in diagrams.net for hand edits.

## Spec format

```json
{
  "title": "לראות את הקול",
  "goals": [
    {
      "text": "התלמיד ילמד כי קול הוא גל",
      "activities": [
        { "type": "הדגמה", "text": "מדמיין הקול (לייזר)", "part": "1" }
      ],
      "subgoals": [
        { "text": "התלמיד יכיר את מאפייני הגל ...",
          "activities": [ { "type": "התנסות", "text": "...", "part": "3" } ] }
      ]
    }
  ]
}
```

- `summary` (optional, top level): one closing activity, such as `{ "type": "סיכום", "text": "...", "part": "9" }`. It is drawn as a wide box at the bottom, fed straight from the trunk, because it wraps up every goal. Put the plan's סיכום here rather than under one goal; tucked under a goal, readers miss it.
- `type`: usually הדגמה, הסבר, התנסות or סיכום. Any label works.
- `part`: optional.
- `subgoals`: optional.

A complete real example is in `references/example-see-sound.json`.

## Layout notes

Columns run from right to left:

1. title and trunk
2. goals
3. sub-goals
4. activities

A goal with no sub-goals is centred on its activities. A goal with sub-goals lines up with its first activity, and its sub-goals hang below it on a separate connector. Fonts are Arial, falling back to Liberation Sans. Box sizes and gaps are in the `G` object at the top of the script, so change them there rather than editing the output.
