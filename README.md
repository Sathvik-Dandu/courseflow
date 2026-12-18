<img src="icons/icon128.png" width="72" alt="CourseFlow logo">

# CourseFlow

A Chrome extension that plays Udemy course videos at up to 32x, keeps them playing in the background, and moves from lecture to lecture on its own.

## Features

- **Speed from 1x to 32x.** Udemy's own player stops at 2x; CourseFlow sets the speed directly and restores it if the player resets it.
- **Keeps playing in the background.** The video carries on when you switch to another tab or app. A pause you make yourself is respected.
- **Auto-play next lesson.** Opens the next lecture when the current one ends.
- **Auto-mark as read.** Ticks the lecture's completion box in the course sidebar when a video ends or a reading lesson has been shown.
- **Reading lessons.** Shown for 8 seconds and scrolled to the end before moving on.
- **Quizzes and assignments are left to you.** With **Skip quizzes & assignments** on, CourseFlow moves past them so you can do them all at the end; with it off, it stops at them. It never answers, submits or marks them complete. If you start one yourself, it pauses.
- **Copy question and options.** Copies the question on screen as plain text. It does not look up or show an answer.

## Install

1. Download this repository (**Code > Download ZIP**) and unzip it, or clone it:
   ```
   git clone https://github.com/Sathvik-Dandu/courseflow.git
   ```
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the folder.
4. Open a Udemy lecture and reload the page. The CourseFlow panel appears at the bottom right.

## Use

1. Pick a speed.
2. Choose the switches you want.
3. Press **Start**. Press **Stop** at any time; a forgotten Start switches itself off after 6 hours.

The toolbar icon opens the same controls.

## Good to know

- **How 32x works.** Chrome will not play a video faster than 16x. At 32x the video plays at 16x and jumps ahead one extra second for every second it plays, so parts of the video are skipped.
- **Sound.** Keep **Mute video** on at high speeds. Browsers may also block autoplay with sound.
- **Background tabs going to sleep.** Chrome's Memory Saver can suspend silent tabs. Add `udemy.com` under "Always keep these sites active" in `chrome://settings/performance`.
- **If a button is not found.** Click **Copy page info** in the panel and include the text when you open an issue.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Extension definition |
| `engine.js` | Lesson flow and the on-page panel |
| `keep-playing.js` | Background playback |
| `popup.html`, `popup.css`, `popup.js` | Toolbar popup |
| `icons/` | Logo |

## Privacy

CourseFlow makes no network requests of its own and collects nothing. Its settings stay in your browser.

CourseFlow is not affiliated with or endorsed by Udemy.
