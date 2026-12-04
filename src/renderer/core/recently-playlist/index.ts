import { isSameMedia } from "@/common/media-util";
import Store from "@/common/store";
import {
    getUserPreferenceIDB,
    setUserPreferenceIDB,
} from "@/renderer/utils/user-perference";
import { Immer } from "immer";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";

const recentlyPlayListStore = new Store<IMusic.IMusicItem[]>([]);

const immer = new Immer({
    autoFreeze: false,
});

/**
 * 最近播放硬上限
 * v2 由 500 调整为 300：回响（`playEvents`）已承担长期统计职责，
 * 「最近播放」只是快捷入口，300 条足够且能降低首屏读取成本。
 */
const HARD_LIMIT = 300;

async function fetchRecentlyPlaylist() {
    return (await getUserPreferenceIDB("recentlyPlayList")) || [];
}

async function setRecentlyPlaylist(musicItems: IMusic.IMusicItem[]) {
    recentlyPlayListStore.setValue(musicItems);
    return await setUserPreferenceIDB("recentlyPlayList", musicItems);
}

export async function setupRecentlyPlaylist() {
    const playList = (await fetchRecentlyPlaylist()).filter(it => !!it);

    recentlyPlayListStore.setValue(playList);
}

export async function addToRecentlyPlaylist(musicItem: IMusic.IMusicItem) {
    if (!musicItem || !musicItem.id || !musicItem.platform) {
        return;
    }

    const playList = recentlyPlayListStore.getValue();
    const existId = playList.findIndex((it) => isSameMedia(musicItem, it));
    let newPlayList = playList;

    if (existId !== -1) {
        newPlayList = immer.produce(playList, (draft) => {
            draft.splice(existId, 1);
        });
    }
    newPlayList = [musicItem].concat(newPlayList).slice(0, HARD_LIMIT);
    setRecentlyPlaylist(newPlayList);
}

export async function removeRecentlyPlayList(musicItem: IMusic.IMusicItem) {
    const playList = recentlyPlayListStore.getValue();
    const existId = playList.findIndex((it) => isSameMedia(musicItem, it));
    let newPlayList = playList;

    if (existId !== -1) {
        newPlayList = immer.produce(playList, (draft) => {
            draft.splice(existId, 1);
        });
        setRecentlyPlaylist(newPlayList);
    }
}

export async function clearRecentlyPlaylist() {
    setRecentlyPlaylist([]);
}

/**
 * 取当前「最近播放」列表（只读快照）。
 *
 * 需要**同步**读一次的场景用它；这里只暴露一个只读取值导出，不改原有写入逻辑。
 */
export const getRecentlyPlaylist = recentlyPlayListStore.getValue;

export function useRecentlyPlaylistSheet() {
    const recentlyPlayList = recentlyPlayListStore.useValue();
    const { t } = useTranslation();

    const musicSheet: IMusic.IMusicSheetItem = useMemo(() => {
        return {
            id: "recently-play",
            title: t("side_bar.recently_play"),
            platform: "recently-play",
            playCount: recentlyPlayList?.length || 0,
            artwork: recentlyPlayList?.[0]?.artwork,
            musicList: recentlyPlayList || [],
        };
    }, [recentlyPlayList, t]);

    return musicSheet;
}
