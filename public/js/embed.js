// 被课堂检测 iframe 嵌入时，给 <html> 加 .embed：顶栏收成子导航、内容铺满。
// 直接打开积分平台时什么都不做。
(function () {
  try {
    if (window.top !== window.self) document.documentElement.classList.add('embed');
  } catch (e) {
    document.documentElement.classList.add('embed');
  }
})();
