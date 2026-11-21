(function () {
  var dark = window.matchMedia('(prefers-color-scheme: dark)').matches
  var root = document.documentElement
  root.dataset.theme = dark ? 'dark' : 'light'
  root.style.colorScheme = dark ? 'dark' : 'light'
  var theme = document.querySelector('meta[name="theme-color"]')
  if (theme) theme.content = dark ? '#69b995' : '#29674f'
})()
