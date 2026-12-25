import { gql } from 'graphql-request';

export const SEARCH_WALLPAPERS = gql`
  query SearchWallpapers(
    $filter: WallpaperFilter
    $sort: WallpaperSort
    $first: Int
    $after: String
  ) {
    searchWallpapers(filter: $filter, sort: $sort, first: $first, after: $after) {
      edges {
        node {
          wallpaperId
          profileId
          asset {
            url
            capabilities {
              kind
              format
              range
              gamut
              coverage {
                width
                height
              }
            }
          }
          variants {
            width
            height
            format
            url
          }
        }
      }
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
    }
  }
`;

export const GET_WALLPAPER = gql`
  query GetWallpaper($wallpaperId: ID!) {
    getWallpaper(wallpaperId: $wallpaperId) {
      wallpaperId
      profileId
      profile {
        id
        version
        handle
        displayName
        picture {
          id
          hdr {
            format
            motion
            gamut
          }
        }
        canonicalPath
      }
      uploadedAt
      updatedAt
      asset {
        id
        url
        capabilities {
          kind
          format
          motion
          range
          gamut
          depth {
            kind
            bits
            baseBits
            mapBits
          }
          alpha
          coverage {
            width
            height
            limits {
              maxWidth
              maxHeight
              maxPixels
              fits
            }
          }
        }
      }
    }
  }
`;

export const GET_PROFILE = gql`
  query GetProfile($id: ID!) {
    profile(id: $id) {
      id
      version
      handle
      displayName
      biographyMarkdown
      picture {
        id
        hdr {
          format
          motion
          gamut
        }
      }
      canonicalPath
    }
  }
`;

export const SEARCH_PROFILES = gql`
  query SearchProfiles($query: String!, $first: Int, $after: String) {
    searchProfiles(query: $query, first: $first, after: $after) {
      edges {
        node {
          id
          version
          handle
          displayName
          picture {
            id
            hdr {
              format
              motion
              gamut
            }
          }
          canonicalPath
        }
      }
      pageInfo {
        hasNextPage
        hasPreviousPage
        startCursor
        endCursor
      }
    }
  }
`;

export const GET_PROFILE_BY_HANDLE = gql`
  query GetProfileByHandle($handle: String!) {
    profileByHandle(handle: $handle) {
      requestedHandle
      isAlias
      canonicalHandle
      profile {
        id
        version
        handle
        displayName
        biographyMarkdown
        picture {
          id
          hdr {
            format
            motion
            gamut
          }
        }
        canonicalPath
      }
    }
  }
`;
