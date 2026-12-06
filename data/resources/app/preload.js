"use strict";
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("xuperDesktopInfo", Object.freeze({
  platform: "windows",
  serviceUrl: ipcRenderer.sendSync("xuper:service-url"),
  appVersion: "3.1.96",
  baseXuperVersion: "3.1.96",
  discoverDlnaDevices: () => ipcRenderer.invoke("xuper:dlna:discover"),
  castToDlnaDevice: payload => ipcRenderer.invoke("xuper:dlna:cast", payload),
  stopDlnaCasting: () => ipcRenderer.invoke("xuper:dlna:stop"),
  toggleFullscreen: () => ipcRenderer.invoke("xuper:window:toggle-fullscreen"),
  getFullscreenState: () => ipcRenderer.invoke("xuper:window:is-fullscreen"),
  getWindowInfo: () => ipcRenderer.invoke("xuper:window:get-info"),
  setWindowSize: payload => ipcRenderer.invoke("xuper:window:set-size", payload),
  maximizeWindow: () => ipcRenderer.invoke("xuper:window:maximize"),
  getVideoProfile: () => ipcRenderer.invoke("xuper:video-profile:get"),
  setVideoProfile: payload => ipcRenderer.invoke("xuper:video-profile:set", payload),
  saveCustomM3uPlaylist: content => ipcRenderer.invoke("xuper:m3u:save", content),
  clearCustomM3uPlaylist: () => ipcRenderer.invoke("xuper:m3u:clear"),
  getTvLanInfo: () => ipcRenderer.invoke("xuper:tv-lan:info"),
  relaunchApp: () => ipcRenderer.invoke("xuper:app:relaunch")
}));
